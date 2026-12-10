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
    `with recursive anc as (
       select n.id, n.parent_id, n.space_id, n.workspace_id, n.type, n.title,
              n.review_state, n.deleted_at, 0 as depth, array[n.id] as visited
         from nodes n
        where n.id = $1
       union all
       select p.id, p.parent_id, p.space_id, p.workspace_id, p.type, p.title,
              p.review_state, p.deleted_at, anc.depth + 1, anc.visited || p.id
         from nodes p
         join anc on p.id = anc.parent_id
        where anc.depth < 16
          and not (p.id = any(anc.visited))
     )
     select anc.id, anc.parent_id, anc.space_id, anc.workspace_id, anc.type, anc.title,
            anc.review_state, anc.deleted_at, anc.depth,
            s.name as space_name, w.name as workspace_name
       from anc
       join spaces s on s.id = anc.space_id
       join workspaces w on w.id = anc.workspace_id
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
    if (r.depth > 0 && r.deleted_at && !target.includeDeleted) continue;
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

/** 计算一组授予关系对应的物化权限摘要（rank + 正交 commenter/approver 标记） */
function summarizeEffectiveRelations(rels: Iterable<Relation>): {
  rank: number;
  hasCommenter: boolean;
  hasApprover: boolean;
} {
  let rank = 0;
  let hasCommenter = false;
  let hasApprover = false;
  for (const r of rels) {
    const rr = RELATION_RANK[r];
    if (rr > rank) rank = rr;
    if (r === "commenter" || rr >= RELATION_RANK.editor) hasCommenter = true;
    if (r === "approver" || rr >= RELATION_RANK.editor) hasApprover = true;
  }
  return { rank, hasCommenter, hasApprover };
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

function buildPeaRelationPredicate(allowedRelations: readonly Relation[], alias = "pea"): string {
  const relSet = new Set(allowedRelations);
  const clauses: string[] = [];
  if (relSet.has("viewer")) {
    clauses.push(`${alias}.relation_rank >= 1`);
  } else {
    if (relSet.has("commenter")) {
      clauses.push(
        relSet.has("editor")
          ? `${alias}.has_commenter = true`
          : `(${alias}.has_commenter = true and ${alias}.relation_rank = 2)`,
      );
    }
    if (relSet.has("approver")) {
      clauses.push(
        relSet.has("editor")
          ? `${alias}.has_approver = true`
          : `(${alias}.has_approver = true and ${alias}.relation_rank = 2)`,
      );
    }
    if (relSet.has("editor")) {
      clauses.push(`${alias}.relation_rank >= 3`);
    } else if (relSet.has("publisher")) {
      clauses.push(`${alias}.relation_rank >= 4`);
    } else if (relSet.has("owner")) {
      clauses.push(`${alias}.relation_rank >= 5`);
    }
  }
  return clauses.length > 0 ? `(${clauses.join(" or ")})` : "false";
}

const poolsWithPeaTable = new WeakSet<Pool>();
const clientsWithPeaTable = new WeakSet<PoolClient>();

async function hasPrincipalEffectiveAccessTable(c: PoolClient, pool?: Pool): Promise<boolean> {
  if ((pool && poolsWithPeaTable.has(pool)) || clientsWithPeaTable.has(c)) {
    return true;
  }
  const res = await c.query<{ exists: boolean }>(
    "select to_regclass('public.principal_effective_access') is not null as exists",
  );
  const ok = res.rows[0]?.exists === true;
  if (ok) {
    clientsWithPeaTable.add(c);
    if (pool) poolsWithPeaTable.add(pool);
  }
  return ok;
}

/**
 * 同步单个主体在工作空间内的物化权限投影（principal_effective_access）。
 * 覆盖：workspace 根对象、所有可访问 space 对象（含工作空间继承下推）、所有显式授权 node 对象（含祖先链聚合）。
 */
export async function syncEffectiveAccessForPrincipal(
  c: PoolClient,
  workspaceId: string,
  principalId: string,
  pool?: Pool,
): Promise<number> {
  if (!(await hasPrincipalEffectiveAccessTable(c, pool))) return 0;
  await c.query("select pg_advisory_xact_lock(hashtext($1))", [
    `pea:${workspaceId}:${principalId}`,
  ]);

  const pRes = await c.query<{ id: string }>(
    "select id from principals where id = $1 and workspace_id = $2",
    [principalId, workspaceId],
  );
  if (!pRes.rows[0]) {
    await c.query(
      "delete from principal_effective_access where workspace_id = $1 and principal_id = $2",
      [workspaceId, principalId],
    );
    return 0;
  }

  const grantRes = await c.query<{ relation: Relation; object: string }>(
    `select relation, object
       from grants
      where workspace_id = $1
        and subject = $2
        and (expires_at is null or expires_at > now())`,
    [workspaceId, subjectOf(principalId)],
  );

  const wsGrants: Relation[] = [];
  const spaceGrants = new Map<string, Relation[]>();
  const nodeGrants = new Map<string, Relation[]>();

  for (const g of grantRes.rows) {
    if (g.object === `workspace:${workspaceId}`) {
      wsGrants.push(g.relation);
    } else if (g.object.startsWith("space:")) {
      const sid = g.object.slice("space:".length);
      const list = spaceGrants.get(sid) ?? [];
      list.push(g.relation);
      spaceGrants.set(sid, list);
    } else if (g.object.startsWith("node:")) {
      const nid = g.object.slice("node:".length);
      const list = nodeGrants.get(nid) ?? [];
      list.push(g.relation);
      nodeGrants.set(nid, list);
    }
  }

  const rowsToWrite: Array<{
    objectType: TargetType;
    objectId: string;
    rank: number;
    hasCommenter: boolean;
    hasApprover: boolean;
  }> = [];

  if (wsGrants.length > 0) {
    const s = summarizeEffectiveRelations(wsGrants);
    rowsToWrite.push({
      objectType: "workspace",
      objectId: workspaceId,
      ...s,
    });
  }

  // 空间层投影：若持有工作空间授权则展开至所有空间；否则仅展开显式授权且存在的空间
  if (wsGrants.length > 0) {
    const spacesRes = await c.query<{ id: string }>(
      "select id from spaces where workspace_id = $1",
      [workspaceId],
    );
    for (const sp of spacesRes.rows) {
      const combined = [...wsGrants, ...(spaceGrants.get(sp.id) ?? [])];
      const s = summarizeEffectiveRelations(combined);
      if (s.rank > 0) {
        rowsToWrite.push({ objectType: "space", objectId: sp.id, ...s });
      }
    }
  } else if (spaceGrants.size > 0) {
    const validSpaces = await c.query<{ id: string }>(
      "select id from spaces where workspace_id = $1 and id = any($2::text[])",
      [workspaceId, [...spaceGrants.keys()]],
    );
    for (const sp of validSpaces.rows) {
      const rels = spaceGrants.get(sp.id);
      if (!rels || rels.length === 0) continue;
      const s = summarizeEffectiveRelations(rels);
      if (s.rank > 0) {
        rowsToWrite.push({ objectType: "space", objectId: sp.id, ...s });
      }
    }
  }

  // 节点层投影：针对所有显式授权节点，向上聚合祖先节点 + 所在空间 + 工作空间授权
  if (nodeGrants.size > 0) {
    const grantedNodeIds = [...nodeGrants.keys()];
    const ancRes = await c.query<{
      seed_id: string;
      anc_id: string;
      space_id: string;
    }>(
      `with recursive anc(seed_id, anc_id, parent_id, space_id, depth, visited) as (
         select n.id, n.id, n.parent_id, n.space_id, 0, array[n.id]
           from nodes n
          where n.workspace_id = $1
            and n.id = any($2::text[])
         union all
         select anc.seed_id, p.id, p.parent_id, anc.space_id, anc.depth + 1, anc.visited || p.id
           from nodes p
           join anc on p.id = anc.parent_id
          where p.workspace_id = $1
            and anc.depth < 16
            and not (p.id = any(anc.visited))
       )
       select seed_id, anc_id, space_id from anc`,
      [workspaceId, grantedNodeIds],
    );

    const bySeed = new Map<string, { spaceId: string; ancIds: Set<string> }>();
    for (const r of ancRes.rows) {
      let entry = bySeed.get(r.seed_id);
      if (!entry) {
        entry = { spaceId: r.space_id, ancIds: new Set() };
        bySeed.set(r.seed_id, entry);
      }
      entry.ancIds.add(r.anc_id);
    }

    for (const [nid, info] of bySeed) {
      const combined: Relation[] = [...wsGrants, ...(spaceGrants.get(info.spaceId) ?? [])];
      for (const aid of info.ancIds) {
        const ng = nodeGrants.get(aid);
        if (ng) combined.push(...ng);
      }
      const s = summarizeEffectiveRelations(combined);
      if (s.rank > 0) {
        rowsToWrite.push({ objectType: "node", objectId: nid, ...s });
      }
    }
  }

  await c.query(
    "delete from principal_effective_access where workspace_id = $1 and principal_id = $2",
    [workspaceId, principalId],
  );

  for (const row of rowsToWrite) {
    await c.query(
      `insert into principal_effective_access
         (workspace_id, principal_id, object_type, object_id, relation_rank, has_commenter, has_approver, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())
       on conflict (workspace_id, principal_id, object_type, object_id) do update
         set relation_rank = excluded.relation_rank,
             has_commenter = excluded.has_commenter,
             has_approver = excluded.has_approver,
             updated_at = now()`,
      [
        workspaceId,
        principalId,
        row.objectType,
        row.objectId,
        row.rank,
        row.hasCommenter,
        row.hasApprover,
      ],
    );
  }

  return rowsToWrite.length;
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

/**
 * 列表/检索/反链/收件箱/回收站通用的行级节点权限 SQL 谓词：
 * 1. 优先走 principal_effective_access 物化投影 O(1) 主键短路（自动规避已过期授权）；
 * 2. 其次走非递归的 workspace:/space: 直接 grants 短路（避免工作空间/空间级授权者触发每行递归 CTE）；
 * 3. 最后回退至递归祖先 node: 授权校验。
 * 可选传入已绑定的工作空间参数占位符（如 "$1"）消除相关子查询，使过期授权检查退化为单次 InitPlan。
 */
export function nodeAclExistsSql(
  subjectParam: string,
  allowedRelations: readonly Relation[],
  nodeAlias = "n",
  includeDeleted = false,
  workspaceParam?: string,
): string {
  const deletedFilter = includeDeleted ? "" : "p.deleted_at is null\n         and ";
  const relList = allowedRelations.map((r) => `'${r}'`).join(",");
  const peaRelPredicate = buildPeaRelationPredicate(allowedRelations, "pea");
  const wsExpr = workspaceParam ?? `${nodeAlias}.workspace_id`;
  return `(
    exists (
      select 1 from principal_effective_access pea
       where pea.workspace_id = ${wsExpr}
         and pea.principal_id = replace(${subjectParam}, 'principal:', '')
         and (
           (pea.object_type = 'workspace' and pea.object_id = ${wsExpr})
           or (pea.object_type = 'space' and pea.object_id = ${nodeAlias}.space_id)
           or (pea.object_type = 'node' and pea.object_id = ${nodeAlias}.id)
         )
         and ${peaRelPredicate}
         and not exists (
           select 1 from grants eg
            where eg.workspace_id = ${wsExpr}
              and eg.subject = ${subjectParam}
              and eg.expires_at is not null
              and eg.expires_at <= now()
         )
    )
    or exists (
      select 1 from grants g
       where g.workspace_id = ${wsExpr}
         and g.subject = ${subjectParam}
         and (
           g.object = 'workspace:' || ${wsExpr}
           or g.object = 'space:' || ${nodeAlias}.space_id
         )
         and g.relation = any(array[${relList}])
         and (g.expires_at is null or g.expires_at > now())
    )
    or exists (
      with recursive anc(id, parent_id, depth, visited) as (
        select ${nodeAlias}.id, ${nodeAlias}.parent_id, 0, array[${nodeAlias}.id]
        union all
        select p.id, p.parent_id, anc.depth + 1, anc.visited || p.id
          from nodes p
          join anc on p.id = anc.parent_id
         where ${deletedFilter}anc.depth < 16
           and not (p.id = any(anc.visited))
      )
      select 1 from grants g
       where g.workspace_id = ${wsExpr}
         and g.subject = ${subjectParam}
         and g.object in (select 'node:' || anc.id from anc)
         and g.relation = any(array[${relList}])
         and (g.expires_at is null or g.expires_at > now())
    )
  )`;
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
  pool?: Pool,
): Promise<boolean> {
  if (principal.status !== "active") return false;
  const wsId = principal.workspace_id;
  const subject = subjectOf(principal.id);

  if (await hasPrincipalEffectiveAccessTable(c, pool)) {
    const peaRes = await c.query<{
      relation_rank: number;
      has_commenter: boolean;
      has_approver: boolean;
    }>(
      `select pea.relation_rank, pea.has_commenter, pea.has_approver
         from principal_effective_access pea
        where pea.workspace_id = $1
          and pea.principal_id = $2
          and pea.object_type = 'workspace'
          and pea.object_id = $1
          and not exists (
            select 1 from grants eg
             where eg.workspace_id = $1
               and eg.subject = $3
               and eg.expires_at is not null
               and eg.expires_at <= now()
          )
        limit 1`,
      [wsId, principal.id, subject],
    );
    const peaRow = peaRes.rows[0];
    if (peaRow && effectiveAccessSatisfies(peaRow, needed)) {
      return true;
    }
  }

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
    `with recursive anc as (
       select n.id, n.parent_id, n.space_id, n.workspace_id, n.type, n.deleted_at, n.updated_at,
              0 as depth, array[n.id] as visited
         from nodes n
        where n.id = $1
       union all
       select p.id, p.parent_id, p.space_id, p.workspace_id, p.type, p.deleted_at, p.updated_at,
              anc.depth + 1, anc.visited || p.id
         from nodes p
         join anc on p.id = anc.parent_id
        where anc.depth < 16
          and not (p.id = any(anc.visited))
     ),
     leaf as (
       select id, space_id, workspace_id, type, deleted_at, updated_at
         from anc
        where depth = 0
        limit 1
     ),
     chain_objects as (
       select 'workspace:' || workspace_id as obj from leaf
       union all
       select 'space:' || space_id as obj from leaf
       union all
       select 'node:' || id as obj from anc where depth = 0 or deleted_at is null
     ),
     matched_grants as (
       select g.relation
         from grants g
         join leaf l on g.workspace_id = l.workspace_id
        where g.workspace_id = $2
          and g.subject = $3
          and g.object in (select obj from chain_objects)
          and (g.expires_at is null or g.expires_at > now())
     )
     select l.workspace_id,
            l.space_id,
            l.type,
            l.deleted_at,
            l.updated_at,
            exists (
              select 1 from matched_grants
               where relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
            ) as can_view,
            exists (
              select 1 from matched_grants
               where relation = any(array['editor','publisher','owner'])
            ) as can_edit,
            exists (
              select 1 from matched_grants
               where relation = 'owner'
            ) as is_owner
       from leaf l`,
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

/**
 * 权限判定：优先检查物化投影 principal_effective_access（自动校验过期授权），
 * 未命中或尚未物化时沿 node → parent_node... → space → workspace 实时查询 grants。
 */
export async function assertAccess(
  c: PoolClient,
  principal: PrincipalRow,
  needed: Relation,
  target: Target,
  pool?: Pool,
): Promise<void> {
  if (principal.status !== "active") {
    throw new AppError("forbidden", "主体已被暂停或吊销");
  }

  const subject = subjectOf(principal.id);

  if (target.type === "workspace" && target.anyScope) {
    if (target.id !== principal.workspace_id) {
      throw new AppError("forbidden", "跨工作空间访问被拒绝");
    }
    if (await hasPrincipalEffectiveAccessTable(c, pool)) {
      const peaRes = await c.query<{
        relation_rank: number;
        has_commenter: boolean;
        has_approver: boolean;
      }>(
        `select pea.relation_rank, pea.has_commenter, pea.has_approver
           from principal_effective_access pea
          where pea.workspace_id = $1
            and pea.principal_id = $2
            and not exists (
              select 1 from grants eg
               where eg.workspace_id = $1
                 and eg.subject = $3
                 and eg.expires_at is not null
                 and eg.expires_at <= now()
            )`,
        [principal.workspace_id, principal.id, subject],
      );
      if (peaRes.rows.some((r) => effectiveAccessSatisfies(r, needed))) {
        return;
      }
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

  const spaceItem = chainMeta.find((m) => m.type === "space");
  const nodeIds = chainMeta.filter((m) => m.type === "node").map((m) => m.id);
  if (await hasPrincipalEffectiveAccessTable(c, pool)) {
    const peaRes = await c.query<{
      relation_rank: number;
      has_commenter: boolean;
      has_approver: boolean;
    }>(
      `select pea.relation_rank, pea.has_commenter, pea.has_approver
         from principal_effective_access pea
        where pea.workspace_id = $1
          and pea.principal_id = $2
          and (
            (pea.object_type = 'workspace' and pea.object_id = $1)
            or ($3::text is not null and pea.object_type = 'space' and pea.object_id = $3)
            or (array_length($4::text[], 1) is not null and pea.object_type = 'node' and pea.object_id = any($4::text[]))
          )
          and not exists (
            select 1 from grants eg
             where eg.workspace_id = $1
               and eg.subject = $5
               and eg.expires_at is not null
               and eg.expires_at <= now()
          )`,
      [principal.workspace_id, principal.id, spaceItem?.id ?? null, nodeIds, subject],
    );
    if (peaRes.rows.some((r) => effectiveAccessSatisfies(r, needed))) {
      return;
    }
  }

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
