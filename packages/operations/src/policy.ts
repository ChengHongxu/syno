import type { Pool, PoolClient } from "pg";
import { AppError } from "@syno/shared";
import type { PrincipalRow } from "@syno/db";
import { RELATION_RANK, type Relation, type Target, type TargetType } from "./types.js";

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
    const space = await c.query<{ id: string; name: string; workspace_id: string; workspace_name: string }>(
      `select s.id, s.name, s.workspace_id, w.name as workspace_name
         from spaces s
         join workspaces w on w.id = s.workspace_id
        where s.id = $1`,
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
    space_name: string;
    workspace_name: string;
  }>(
    `select n.id, n.parent_id, n.space_id, n.workspace_id, n.type, n.title,
            n.review_state, n.deleted_at, anc.depth,
            s.name as space_name, w.name as workspace_name
       from nodes leaf
       cross join lateral node_acl_ancestors(leaf.workspace_id, leaf.space_id, leaf.id, leaf.parent_id) anc
       join nodes n on n.id = anc.id
       join spaces s on s.id = leaf.space_id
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

/** 刷新授权投影。所有授权写入口均在数据库变更的同一事务内调用。 */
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
  return grantExistsSql(subjectParam, ALL_RELATIONS, workspaceExpr,
    `g.object in ('workspace:' || ${workspaceExpr}, 'space:' || ${spaceExpr})`);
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
  const direct = subjectParams.map((param) =>
    spaceViewerAclExistsSql(param, `${spaceAlias}.id`, `${spaceAlias}.workspace_id`),
  ).join(" and ");
  const nodes = subjectParams.map((param) => nodeViewerAclExistsSql(param, "visible_node")).join(" and ");
  return `((${direct}) or exists (
    select 1 from nodes visible_node
     where visible_node.workspace_id = ${spaceAlias}.workspace_id
       and visible_node.space_id = ${spaceAlias}.id and visible_node.deleted_at is null
       and ${nodes}
  ))`;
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
  return `(${direct} or ${inherited})`;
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

/**
 * 快速判定主体是否直接在工作空间根对象（workspace:<wsId>）上满足所需关系。
 * 命中后列表/检索/收件箱等读路径可跳过逐行 nodeViewerAclExistsSql 过滤。
 */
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
        and (expires_at is null or expires_at > now())`,
    [wsId, subject, `workspace:${wsId}`],
  );
  return res.rows.some((r) => relationImplies(r.relation, needed));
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
