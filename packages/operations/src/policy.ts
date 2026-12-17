import type { Pool, PoolClient } from "pg";
import { AppError } from "@syno/shared";
import { z } from "zod";
import type { PrincipalRow } from "@syno/db";
import { RELATION_RANK, type OpContext, type Relation, type Target, type TargetType } from "./types.js";

const TagSchema = z.string().transform((value, ctx) => {
  const tag = value.trim().replace(/^(?:#\s*)+/u, "").replace(/\s+/gu, " ");
  if (/\p{Cc}/u.test(value) || [...tag].length > 64) {
    ctx.addIssue({ code: "custom", message: "Tags must have at most 64 characters and contain no control characters" });
    return z.NEVER;
  }
  return tag;
});
export const TagsSchema = z.array(TagSchema).max(50).transform((tags) => [...new Set(tags.filter(Boolean))]);
export const TagMatchSchema = z.enum(["any", "all"]);
export const ExternalRefSchema = z.string().max(512).regex(/^[a-zA-Z][a-zA-Z0-9+.-]*:[a-zA-Z0-9_.-]+:[^:\s\p{Cc}]+$/u);

export function normalizeTags(input: unknown): string[] {
  const parsed = TagsSchema.safeParse(input ?? []);
  if (!parsed.success) throw new AppError("bad_request", parsed.error.issues[0]?.message ?? "Invalid tags");
  return parsed.data;
}

export function syncTagProps(props: Record<string, unknown>, tags: string[]) {
  const next = { ...props };
  if (tags.length) next.tags = tags;
  else delete next.tags;
  return next;
}

export function resolveTagProps(props: Record<string, unknown>, explicitTags?: unknown) {
  const tags = normalizeTags(explicitTags === undefined ? props.tags : explicitTags);
  return { tags, props: syncTagProps(props, tags) };
}

export function tagsMatchSql(item: string, filter: string, mode: string) {
  return `(coalesce(cardinality(${filter}::text[]), 0) = 0 or (case when ${mode} = 'any' then ${item} && ${filter}::text[] else ${item} @> ${filter}::text[] end))`;
}
export const SensitivitySchema = z.enum(["public", "normal", "confidential", "restricted"]);
export const RevisionSchema = z.number().int().positive();

export function assertExpectedRevision(row: { revision: string }, expected?: number): void {
  const currentRevision = Number(row.revision);
  if (expected !== undefined && expected !== currentRevision) {
    throw new AppError("conflict", "Node revision has changed", { currentRevision });
  }
}

export function effectiveNodeTagsSql(alias: string, spaceId = `${alias}.space_id`) {
  const spaceDefault = (column: string) => `(select tag_space.${column} from spaces tag_space where tag_space.id = ${spaceId})`;
  return {
    tags: `merge_distinct_tags(${alias}.tags, ${spaceDefaultTagsSql(spaceId, `${alias}.workspace_id`)})`,
    sensitivity: `coalesce(${alias}.sensitivity, ${spaceDefault("default_sensitivity")}, 'normal')`,
  };
}

export function subjectAllowsTagsSql(subject: string, workspace: string, tags: string): string {
  return `subject_allows_tags(${workspace}, ${subject}, ${tags})`;
}

export function nodeTagsAllowedSql(subjects: string[], alias: string, targetSpace?: string): string {
  const { tags } = effectiveNodeTagsSql(alias, targetSpace);
  return subjects.map((subject) => subjectAllowsTagsSql(subject, `${alias}.workspace_id`, tags)).join(" and ");
}

export async function assertNodeTags(c: PoolClient, ctx: OpContext, ids: string[], targetSpaceId?: string) {
  if (!ids.length) return;
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const params = subjects.map((_, i) => `$${i + 3}`);
  const values = [ids, ctx.principal.workspace_id, ...subjects];
  const targetSpace = targetSpaceId ? `$${values.push(targetSpaceId)}` : undefined;
  const acl = nodeTagsAllowedSql(params, "n", targetSpace);
  const result = await c.query(
    `select 1 from nodes n where n.id = any($1::text[]) and n.workspace_id = $2 and not (${acl}) limit 1`,
    values,
  );
  if (result.rowCount) throw new AppError("forbidden", "Affected node is outside the principal's tag policy");
}

export async function assertTags(c: PoolClient, principal: PrincipalRow, actBy: PrincipalRow | null | undefined, tags: string[]) {
  const subjects = accessSubjects(principal, actBy);
  const predicates = subjects.map((_, i) => subjectAllowsTagsSql(`$${i + 3}`, '$1', '$2'));
  const result = await c.query<{ allowed: boolean }>(`select ${predicates.join(" and ")} as allowed`,
    [principal.workspace_id, tags, ...subjects]);
  if (!result.rows[0]?.allowed) throw new AppError("forbidden", "Tags are outside the principal's tag policy");
}

/** Serialize mode changes with affected operations without locking grant_epoch updates. */
export async function lockWorkspaceSetting(c: PoolClient, workspaceId: string, setting: string, exclusive = false) {
  const lock = exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  await c.query(`select ${lock}(hashtextextended($1, 0))`, [setting + ":" + workspaceId]);
}

export const ALL_RELATIONS: readonly Relation[] = [
  "viewer",
  "commenter",
  "approver",
  "editor",
  "publisher",
  "owner",
];

export function subjectOf(principalId: string): string {
  return `principal:${principalId}`;
}

/**
 * Zanzibar 关系蕴含格（lattice）：
 *   owner(5) ⊃ publisher(4) ⊃ editor(3) ⊃ { commenter(2), approver(2) } ⊃ viewer(1)
 * 注意 commenter 与 approver 同处第 2 层但职责正交：评论者不能代替审批者签署提案/复盘，反之亦然；
 * editor 及以上同时蕴含 commenter 与 approver。
 */
export function relationImplies(granted: Relation, needed: Relation): boolean {
  if (granted === needed) return true;
  if (needed === "commenter") {
    return RELATION_RANK[granted] >= RELATION_RANK.editor;
  }
  if (needed === "approver") {
    return RELATION_RANK[granted] >= RELATION_RANK.editor;
  }
  return RELATION_RANK[granted] >= RELATION_RANK[needed];
}

/** 根据一组直接或继承得到的授权关系，展开所有被满足的关系集合（按由弱到强固定顺序） */
export function expandSatisfiedRelations(grantedRelations: Iterable<Relation>): Relation[] {
  const list = Array.from(grantedRelations);
  if (list.length === 0) return [];
  return ALL_RELATIONS.filter((need) => list.some((g) => relationImplies(g, need)));
}

/** 选出代表性的最高主关系（同级并存 commenter + approver 时优先展示治理职责更强的 approver） */
export function pickPrimaryRelation(relations: Iterable<Relation>): Relation | null {
  const order: readonly Relation[] = ["owner", "publisher", "editor", "approver", "commenter", "viewer"];
  const set = new Set(relations);
  for (const r of order) {
    if (set.has(r)) return r;
  }
  return null;
}

export interface ChainNodeMeta {
  object: string;
  type: TargetType;
  id: string;
  nodeType: string | null;
  title: string;
  reviewState: string | null;
  tags?: string[];
}

/**
 * 解析目标对象自近而远的完整继承链：
 *   node:<leaf> → node:<parent_1> → ... → space:<spaceId> → workspace:<wsId>
 * 递归深度上限 16 并带环路保护（visited 数组），单次 SQL 往返同时取出各层标题供权限矩阵溯源展示。
 */
export async function resolveTargetChain(
  c: PoolClient,
  workspaceId: string,
  target: Target,
): Promise<ChainNodeMeta[]> {
  if (target.type === "workspace") {
    if (target.id !== workspaceId) {
      throw new AppError("forbidden", "跨工作空间访问被拒绝");
    }
    const ws = await c.query<{ id: string; name: string }>(
      "select id, name from workspaces where id = $1",
      [target.id],
    );
    const row = ws.rows[0];
    if (!row) throw new AppError("not_found", "工作空间不存在");
    return [
      {
        object: `workspace:${row.id}`,
        type: "workspace",
        id: row.id,
        nodeType: null,
        title: row.name,
        reviewState: null,
      },
    ];
  }

  if (target.type === "space") {
    const space = await c.query<{ id: string; name: string; workspace_id: string; workspace_name: string; default_tags: string[] }>(
      `select s.id, s.name, s.workspace_id, s.default_tags, w.name as workspace_name
         from spaces s
         join workspaces w on w.id = s.workspace_id
        where s.id = $1 ${target.includeDeleted ? "" : "and s.deleted_at is null"}`,
      [target.id],
    );
    const row = space.rows[0];
    if (!row) throw new AppError("not_found", "空间不存在");
    if (row.workspace_id !== workspaceId) {
      throw new AppError("forbidden", "跨工作空间访问被拒绝");
    }
    return [
      {
        object: `space:${row.id}`,
        type: "space",
        id: row.id,
        nodeType: null,
        title: row.name,
        reviewState: null,
        tags: row.default_tags,
      },
      {
        object: `workspace:${row.workspace_id}`,
        type: "workspace",
        id: row.workspace_id,
        nodeType: null,
        title: row.workspace_name,
        reviewState: null,
      },
    ];
  }

  const res = await c.query<{
    id: string;
    parent_id: string | null;
    space_id: string;
    workspace_id: string;
    type: string;
    title: string;
    review_state: string;
    deleted_at: Date | null;
    depth: number;
    effective_tags: string[];
    space_name: string;
    workspace_name: string;
  }>(
    `select n.id, n.parent_id, n.space_id, n.workspace_id, n.type, n.title,
            n.review_state, n.deleted_at, anc.depth, ${effectiveNodeTagsSql("leaf").tags} as effective_tags,
            s.name as space_name, w.name as workspace_name
       from nodes leaf
       cross join lateral node_acl_ancestors(leaf.workspace_id, leaf.space_id, leaf.id, leaf.parent_id) anc
       join nodes n on n.id = anc.id
       join spaces s on s.id = leaf.space_id and s.workspace_id = leaf.workspace_id and s.deleted_at is null
       join workspaces w on w.id = leaf.workspace_id
      where leaf.id = $1
      order by anc.depth asc`,
    [target.id],
  );

  const leaf = res.rows[0];
  if (!leaf) throw new AppError("not_found", "节点不存在");
  if (leaf.workspace_id !== workspaceId) {
    throw new AppError("forbidden", "跨工作空间访问被拒绝");
  }
  if (leaf.deleted_at && !target.includeDeleted) {
    throw new AppError("not_found", "节点已删除");
  }

  const chain: ChainNodeMeta[] = [];
  for (const r of res.rows) {
    chain.push({
      object: `node:${r.id}`,
      type: "node",
      id: r.id,
      nodeType: r.type,
      title: r.title || "未命名文档",
      reviewState: r.review_state,
      ...(r.depth === 0 ? { tags: r.effective_tags } : {}),
    });
  }
  chain.push({
    object: `space:${leaf.space_id}`,
    type: "space",
    id: leaf.space_id,
    nodeType: null,
    title: leaf.space_name,
    reviewState: null,
  });
  chain.push({
    object: `workspace:${leaf.workspace_id}`,
    type: "workspace",
    id: leaf.workspace_id,
    nodeType: null,
    title: leaf.workspace_name,
    reviewState: null,
  });
  return chain;
}

/** 判定一行 principal_effective_access 物化投影是否满足所需关系 */
export function effectiveAccessSatisfies(
  row: { relation_rank: number; has_commenter: boolean; has_approver: boolean },
  needed: Relation,
): boolean {
  if (needed === "viewer") return row.relation_rank >= RELATION_RANK.viewer;
  if (needed === "commenter") {
    return row.has_commenter || row.relation_rank >= RELATION_RANK.editor;
  }
  if (needed === "approver") {
    return row.has_approver || row.relation_rank >= RELATION_RANK.editor;
  }
  return row.relation_rank >= RELATION_RANK[needed];
}

/** 显式刷新授权投影。 */
export async function syncEffectiveAccessForPrincipal(
  c: PoolClient,
  workspaceId: string,
  principalId: string,
  _pool?: Pool,
): Promise<number> {
  const res = await c.query<{ count: number }>(
    "select refresh_principal_effective_access($1, $2) as count",
    [workspaceId, principalId],
  );
  return res.rows[0]?.count ?? 0;
}

/** 同步工作空间内所有主体的物化权限投影（适用于新增空间或冷启动重建）。 */
export async function syncEffectiveAccessForWorkspace(
  c: PoolClient,
  workspaceId: string,
  pool?: Pool,
): Promise<number> {
  const res = await c.query<{ id: string }>(
    "select id from principals where workspace_id = $1 order by id asc",
    [workspaceId],
  );
  let total = 0;
  for (const row of res.rows) {
    total += await syncEffectiveAccessForPrincipal(c, workspaceId, row.id, pool);
  }
  return total;
}

function grantExistsSql(
  subjectParam: string,
  allowedRelations: readonly Relation[],
  workspace: string,
  objectPredicate: string,
): string {
  const relations = allowedRelations.map((r) => `'${r}'`).join(",");
  if (!relations) return "false";
  return `exists (
    select 1 from grants g
     where g.workspace_id = ${workspace} and g.subject = ${subjectParam}
       and (${objectPredicate}) and g.relation in (${relations})
       and (g.expires_at is null or g.expires_at > now())
  )`;
}

export function spaceViewerAclExistsSql(
  subjectParam: string,
  spaceExpr: string,
  workspaceExpr: string,
): string {
  return spaceAclExistsSql(subjectParam, "viewer", spaceExpr, workspaceExpr);
}

export function spaceDefaultTagsSql(space: string, workspace: string) {
  return `(select tag_space.default_tags from spaces tag_space
    where tag_space.id = (${space}) and tag_space.workspace_id = ${workspace})`;
}

export function liveSpaceExistsSql(space: string, workspace: string): string {
  return `exists (select 1 from spaces live_space where live_space.id = (${space})
    and live_space.workspace_id = ${workspace} and live_space.deleted_at is null)`;
}

export function spaceGrantExistsSql(subject: string, needed: Relation, space: string, workspace: string): string {
  return grantExistsSql(subject, ALL_RELATIONS.filter((relation) => relationImplies(relation, needed)), workspace,
    `g.object in ('workspace:' || ${workspace}, 'space:' || (${space}))`);
}

export function spaceItemAclSql(subjects: string[], needed: Relation, space: string, workspace: string, tags = "item_space.default_tags") {
  return `exists (select 1 from spaces item_space where item_space.id = (${space}) and item_space.workspace_id = ${workspace}
    and item_space.deleted_at is null
    and ${subjects.map((subject) => `(${spaceGrantExistsSql(subject, needed, "item_space.id", workspace)}
      and ${subjectAllowsTagsSql(subject, workspace, tags)})`).join(" and ")})`;
}

export function spaceAclExistsSql(subject: string, needed: Relation, space: string, workspace: string): string {
  return spaceItemAclSql([subject], needed, space, workspace);
}

export function accessSubjects(
  principal: PrincipalRow,
  actByPrincipal?: PrincipalRow | null,
): string[] {
  return actByPrincipal && actByPrincipal.id !== principal.id
    ? [subjectOf(principal.id), subjectOf(actByPrincipal.id)]
    : [subjectOf(principal.id)];
}

/** Spaces are discoverable through a space grant or a node visible to every actor. */
export function visibleSpaceSql(subjectParams: string[], spaceAlias = "s"): string {
  const direct = allSubjectsViewSpaceSql(subjectParams, `${spaceAlias}.id`, `${spaceAlias}.workspace_id`);
  return `(${spaceAlias}.deleted_at is null and (${direct} or exists (
    select 1 from nodes visible_node
     where visible_node.workspace_id = ${spaceAlias}.workspace_id
       and visible_node.space_id = ${spaceAlias}.id and visible_node.deleted_at is null
       and ${allSubjectsViewNodeSql(subjectParams, "visible_node")}
  )))`;
}

/** 实时授权沿当前祖先链计算，避免投影因节点移动、删除或授权过期而产生陈旧权限。 */
export function nodeAclExistsSql(
  subjectParam: string,
  allowedRelations: readonly Relation[],
  nodeAlias = "n",
  _includeDeleted = false,
  workspaceParam?: string,
): string {
  const workspace = workspaceParam ?? `${nodeAlias}.workspace_id`;
  const space = `${nodeAlias}.space_id`;
  const direct = grantExistsSql(subjectParam, allowedRelations, workspace,
    `g.object in ('workspace:' || ${workspace}, 'space:' || ${space})`);
  const inherited = grantExistsSql(subjectParam, allowedRelations, workspace,
    `g.object in (select 'node:' || a.id from node_acl_ancestors(
      ${workspace}, ${space}, ${nodeAlias}.id, ${nodeAlias}.parent_id) a)`);
  return `(${liveSpaceExistsSql(space, workspace)} and (${direct} or ${inherited})
    and ${subjectAllowsTagsSql(subjectParam, workspace, effectiveNodeTagsSql(nodeAlias).tags)})`;
}

export function nodeViewerAclExistsSql(
  subjectParam: string,
  nodeAlias = "n",
  includeDeleted = false,
  workspaceParam?: string,
): string {
  return nodeAclExistsSql(
    subjectParam,
    ["viewer", "commenter", "approver", "editor", "publisher", "owner"],
    nodeAlias,
    includeDeleted,
    workspaceParam,
  );
}

export function nodeEditorAclExistsSql(
  subjectParam: string,
  nodeAlias = "n",
  includeDeleted = false,
  workspaceParam?: string,
): string {
  return nodeAclExistsSql(
    subjectParam,
    ["editor", "publisher", "owner"],
    nodeAlias,
    includeDeleted,
    workspaceParam,
  );
}

export function subjectParams(subjects: readonly string[], start: number): string[] {
  return subjects.map((_, i) => `$${start + i}`);
}

export function allSubjectsViewNodeSql(subjects: string[], alias: string, workspaceParam?: string): string {
  const liveSpace = liveSpaceExistsSql(`${alias}.space_id`, workspaceParam ?? `${alias}.workspace_id`);
  if (subjects.length === 0) return liveSpace;
  // A caller with a fixed workspace can evaluate root grants once in the same statement.
  if (workspaceParam) {
    const scopedChecks = subjects.map((subject) => {
      const granted = allSubjectsViewWorkspaceSql([subject], workspaceParam);
      const unrestricted = unrestrictedPrincipalSql(workspaceParam, `substring(${subject}::text from 11)`);
      return `(case when ${granted} and ${unrestricted} then true
        else ${nodeViewerAclExistsSql(subject, alias, false, workspaceParam)} end)`;
    });
    return `(${[liveSpace, ...scopedChecks].join(" and ")})`;
  }
  return subjects.map((subject) => nodeViewerAclExistsSql(subject, alias)).join(" and ");
}

export function allSubjectsEditNodeSql(subjects: string[], alias: string): string {
  return subjects.map((subject) => nodeEditorAclExistsSql(subject, alias)).join(" and ") || "true";
}

export function allSubjectsViewSpaceSql(subjects: string[], space: string, workspace: string): string {
  if (subjects.length === 0) return liveSpaceExistsSql(space, workspace);
  return subjects.map((subject) => spaceViewerAclExistsSql(subject, space, workspace)).join(" and ");
}

export function allSubjectsViewWorkspaceSql(subjects: string[], workspace: string): string {
  return allSubjectsWorkspaceAclSql(subjects, "viewer", workspace);
}

export function allSubjectsWorkspaceAclSql(subjects: string[], needed: Relation, workspace: string): string {
  const relations = ALL_RELATIONS.filter((relation) => relationImplies(relation, needed));
  return subjects.map((subject) => grantExistsSql(subject, relations, workspace,
    `g.object = 'workspace:' || ${workspace}`)).join(" and ") || "true";
}

export function visibleNodeRefSql(subjects: string[], workspace: string, id: string, includeDeleted = false): string {
  return `exists (select 1 from nodes access_node
    where access_node.workspace_id = ${workspace} and access_node.id = (${id})
      ${includeDeleted ? "" : "and access_node.deleted_at is null"}
      and ${allSubjectsViewNodeSql(subjects, "access_node")})`;
}

/** A node's tags controls node-linked rows. Space-only rows require direct space visibility. */
export function visibleTargetSql(subjects: string[], workspace: string, node: string, space: string, includeDeleted = false): string {
  return `(case when (${node}) is not null then ${visibleNodeRefSql(subjects, workspace, node, includeDeleted)}
    when (${space}) is not null then ${allSubjectsViewSpaceSql(subjects, space, workspace)} else true end)`;
}

export function visibleChangeTargetSql(
  subjects: string[],
  alias: string,
  { primaryNodeChecked = false } = {},
): string {
  const payload = `${alias}.payload`;
  const workspace = `${alias}.workspace_id`;
  const filters: string[] = [];
  if (!primaryNodeChecked) {
    const node = `coalesce(${alias}.node_id, ${payload}->>'nodeId', ${payload}->>'recordId',
      ${payload}->>'collectionId', ${payload}->>'parentId')`;
    const space = `coalesce(${payload}->>'spaceId', case when (${payload}->>'object') like 'space:%'
      then substring((${payload}->>'object') from 7) end, ${payload}#>>'{to,spaceId}')`;
    filters.push(visibleTargetSql(subjects, workspace, node, space, true));
  }
  const previousSpace = `${payload}#>>'{from,spaceId}'`;
  filters.push(`(${previousSpace} is null or ${allSubjectsViewSpaceSql(subjects, previousSpace, workspace)})`);
  if (subjects.length > 0) {
    const beforeTags = `case when jsonb_typeof(${payload}->'beforeTags') = 'array'
      then array(select jsonb_array_elements_text(${payload}->'beforeTags')) end`;
    const beforeAllowed = subjects.map((subject) => subjectAllowsTagsSql(subject, workspace, beforeTags));
    filters.push(`(jsonb_typeof(${payload}->'beforeTags') is distinct from 'array' or (${beforeAllowed.join(" and ")}))`);
  }
  return `(${filters.join(" and ")})`;
}

export function visibleProposalTargetsSql(subjects: string[], proposalId: string): string {
  return `not exists (select 1 from changes proposal_change where proposal_change.proposal_id = ${proposalId}
    and not ${visibleChangeTargetSql(subjects, "proposal_change")})`;
}

function unrestrictedPrincipalSql(workspace: string, id: string): string {
  return `exists (select 1 from principals p where p.id = ${id} and p.workspace_id = ${workspace}
    and p.status = 'active' and (p.kind = 'human' or (p.allow_tags is null and cardinality(p.deny_tags) = 0)))`;
}

/** An active, unrestricted workspace grantee does not need per-target viewer checks. */
export async function hasWorkspaceRelation(
  c: PoolClient,
  principal: PrincipalRow,
  needed: Relation,
  _pool?: Pool,
): Promise<boolean> {
  if (principal.status !== "active") return false;
  const wsId = principal.workspace_id;
  const subject = subjectOf(principal.id);

  const res = await c.query<{ relation: Relation }>(
    `select relation from grants
      where workspace_id = $1
        and subject = $2
        and object = $3
        and (expires_at is null or expires_at > now())
        and ${unrestrictedPrincipalSql("$1", "$4")}`,
    [wsId, subject, `workspace:${wsId}`, principal.id],
  );
  return res.rows.some((r) => relationImplies(r.relation, needed));
}

/** Subjects that still require per-target viewer checks. A workspace grant never skips block ACLs. */
export async function resolveScopedViewerSubjects(
  c: PoolClient,
  principal: PrincipalRow,
  actByPrincipal?: PrincipalRow | null,
): Promise<string[]> {
  const actors = actByPrincipal && actByPrincipal.id !== principal.id ? [principal, actByPrincipal] : [principal];
  const subjects: string[] = [];
  for (const actor of actors) {
    if (!await hasWorkspaceRelation(c, actor, "viewer")) subjects.push(subjectOf(actor.id));
  }
  return subjects;
}

export interface NodeAccessSummary {
  exists: boolean;
  deleted: boolean;
  workspaceId: string | null;
  spaceId: string | null;
  type: string | null;
  updatedAt: Date | null;
  canView: boolean;
  canEdit: boolean;
  isOwner: boolean;
}

/**
 * 单次 SQL 查询解析节点的存在性、基础元数据与主体的 viewer / editor / owner 权限摘要。
 * 专供协作握手与热路径使用，避免多次串联调用 assertAccess 产生 10+ 次往返。
 */
export async function resolveNodeAccessSummary(
  c: PoolClient,
  principal: PrincipalRow,
  nodeId: string,
  _pool?: Pool,
): Promise<NodeAccessSummary> {
  const subject = subjectOf(principal.id);
  const res = await c.query<{
    workspace_id: string;
    space_id: string;
    type: string;
    deleted_at: Date | null;
    updated_at: Date;
    can_view: boolean;
    can_edit: boolean;
    is_owner: boolean;
  }>(
    `select n.workspace_id, n.space_id, n.type, n.deleted_at, n.updated_at,
            ${nodeViewerAclExistsSql("$3", "n", false, "$2")} as can_view,
            ${nodeEditorAclExistsSql("$3", "n", false, "$2")} as can_edit,
            ${nodeAclExistsSql("$3", ["owner"], "n", false, "$2")} as is_owner
       from nodes n where n.id = $1 and n.workspace_id = $2`,
    [nodeId, principal.workspace_id, subject],
  );

  const row = res.rows[0];
  if (!row) {
    return {
      exists: false,
      deleted: false,
      workspaceId: null,
      spaceId: null,
      type: null,
      updatedAt: null,
      canView: false,
      canEdit: false,
      isOwner: false,
    };
  }
  const active = principal.status === "active";
  const sameWorkspace = row.workspace_id === principal.workspace_id;
  const deleted = row.deleted_at !== null;
  return {
    exists: true,
    deleted,
    workspaceId: row.workspace_id,
    spaceId: row.space_id,
    type: row.type,
    updatedAt: row.updated_at,
    canView: active && sameWorkspace && !deleted && Boolean(row.can_view),
    canEdit: active && sameWorkspace && !deleted && Boolean(row.can_edit),
    isOwner: active && sameWorkspace && !deleted && Boolean(row.is_owner),
  };
}

/** 根据目标的当前继承链查询生效授权。 */
export async function assertAccess(
  c: PoolClient,
  principal: PrincipalRow,
  needed: Relation,
  target: Target,
  _pool?: Pool,
): Promise<void> {
  if (principal.status !== "active") {
    throw new AppError("forbidden", "主体已被暂停或吊销");
  }

  const subject = subjectOf(principal.id);

  if (target.type === "workspace" && target.anyScope) {
    if (target.id !== principal.workspace_id) {
      throw new AppError("forbidden", "跨工作空间访问被拒绝");
    }
    const res = await c.query<{ relation: Relation }>(
      `select relation from grants
        where workspace_id = $1 and subject = $2
          and (expires_at is null or expires_at > now())`,
      [principal.workspace_id, subject],
    );
    const ok = res.rows.some((r) => relationImplies(r.relation, needed));
    if (!ok) {
      throw new AppError("forbidden", `需要 ${needed} 权限`, {
        target: `${target.type}:${target.id}`,
        required: needed,
        granted: res.rows.map((r) => r.relation),
      });
    }
    return;
  }

  const chainMeta = await resolveTargetChain(c, principal.workspace_id, target);
  if (target.type === "node") await assertTags(c, principal, null, chainMeta[0]?.tags ?? []);
  if (target.type === "space" && needed === "viewer") {
    const visible = await c.query(
      `select 1 from spaces s where s.id = $1 and s.workspace_id = $2 and ${visibleSpaceSql(["$3"])}`,
      [target.id, principal.workspace_id, subject],
    );
    if (visible.rowCount) return;
    throw new AppError("forbidden", "Space is outside the principal's access");
  }
  if (target.type === "space" && !target.useResultingTags) await assertTags(c, principal, null, chainMeta[0]?.tags ?? []);
  const chain = chainMeta.map((m) => m.object);

  const res = await c.query<{ relation: Relation }>(
    `select relation from grants
      where workspace_id = $1 and subject = $2 and object = any($3::text[])
        and (expires_at is null or expires_at > now())`,
    [principal.workspace_id, subject, chain],
  );

  const ok = res.rows.some((r) => relationImplies(r.relation, needed));
  if (!ok) {
    throw new AppError("forbidden", `需要 ${needed} 权限`, {
      target: `${target.type}:${target.id}`,
      required: needed,
      granted: res.rows.map((r) => r.relation),
    });
  }
}

/**
 * D11 防困惑代理人（Anti-Confused-Deputy）：
 * 当人类触发共享 Agent 执行操作（ctx.actByPrincipal 存在）时，强制取 Invoker ∩ Agent 权限交集，
 * 任一方缺少目标访问权限即拒绝，杜绝经由高权 Agent 越权读/写无权访问的空间或文档。
 */
export async function assertDelegatedAccess(
  c: PoolClient,
  principal: PrincipalRow,
  actByPrincipal: PrincipalRow | null | undefined,
  needed: Relation,
  target: Target,
  pool?: Pool,
): Promise<void> {
  if (!actByPrincipal || actByPrincipal.id === principal.id) {
    await assertAccess(c, principal, needed, target, pool);
    return;
  }
  if (target.type === "space" && needed === "viewer") {
    if (principal.status !== "active" || actByPrincipal.status !== "active" ||
        principal.workspace_id !== actByPrincipal.workspace_id) throw new AppError("forbidden", "委托权限不足：触发者或 Agent 缺少目标空间的查看权限");
    const subjects = accessSubjects(principal, actByPrincipal);
    const visible = await c.query(
      `select 1 from spaces s where s.id = $1 and s.workspace_id = $2 and ${visibleSpaceSql(subjectParams(subjects, 3))}`,
      [target.id, principal.workspace_id, ...subjects],
    );
    if (visible.rowCount) return;
    throw new AppError("forbidden", "委托权限不足：触发者或 Agent 缺少目标空间的查看权限");
  }
  try {
    await assertAccess(c, principal, needed, target, pool);
  } catch (err) {
    if (err instanceof AppError && err.code === "forbidden") {
      throw new AppError(
        "forbidden",
        `委托权限不足：触发者或 Agent 缺少目标访问权限（${err.message}）`,
        { actor: principal.id, actBy: actByPrincipal.id, ...(err.details as object | undefined) },
      );
    }
    throw err;
  }
  try {
    await assertAccess(c, actByPrincipal, needed, target, pool);
  } catch (err) {
    if (err instanceof AppError && err.code === "forbidden") {
      throw new AppError(
        "forbidden",
        `委托权限不足：触发者或 Agent 缺少目标访问权限（${err.message}）`,
        { actor: principal.id, actBy: actByPrincipal.id, ...(err.details as object | undefined) },
      );
    }
    throw err;
  }
}
