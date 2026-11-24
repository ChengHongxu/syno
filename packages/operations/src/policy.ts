import type { PoolClient } from "pg";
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

/**
 * 列表/检索/反链/收件箱/回收站通用的行级节点权限 SQL 谓词：
 * 支持沿 parent_id 父目录递归向上匹配 node:<ancestorId>、space:<spaceId> 或 workspace:<wsId> 上的有效授权。
 */
export function nodeAclExistsSql(
  subjectParam: string,
  allowedRelations: readonly Relation[],
  nodeAlias = "n",
  includeDeleted = false,
): string {
  const deletedFilter = includeDeleted ? "" : "p.deleted_at is null\n         and ";
  const relList = allowedRelations.map((r) => `'${r}'`).join(",");
  return `exists (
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
     where g.workspace_id = ${nodeAlias}.workspace_id
       and g.subject = ${subjectParam}
       and (
         g.object = 'workspace:' || ${nodeAlias}.workspace_id
         or g.object = 'space:' || ${nodeAlias}.space_id
         or g.object in (select 'node:' || anc.id from anc)
       )
       and g.relation = any(array[${relList}])
       and (g.expires_at is null or g.expires_at > now())
  )`;
}

export function nodeViewerAclExistsSql(
  subjectParam: string,
  nodeAlias = "n",
  includeDeleted = false,
): string {
  return nodeAclExistsSql(
    subjectParam,
    ["viewer", "commenter", "approver", "editor", "publisher", "owner"],
    nodeAlias,
    includeDeleted,
  );
}

export function nodeEditorAclExistsSql(
  subjectParam: string,
  nodeAlias = "n",
  includeDeleted = false,
): string {
  return nodeAclExistsSql(
    subjectParam,
    ["editor", "publisher", "owner"],
    nodeAlias,
    includeDeleted,
  );
}

/**
 * 权限判定：沿 node → parent_node... → space → workspace 向上查找。
 */
export async function assertAccess(
  c: PoolClient,
  principal: PrincipalRow,
  needed: Relation,
  target: Target,
): Promise<void> {
  if (principal.status !== "active") {
    throw new AppError("forbidden", "主体已被暂停或吊销");
  }

  if (target.type === "workspace" && target.anyScope) {
    if (target.id !== principal.workspace_id) {
      throw new AppError("forbidden", "跨工作空间访问被拒绝");
    }
    const res = await c.query<{ relation: Relation }>(
      `select relation from grants
        where workspace_id = $1 and subject = $2
          and (expires_at is null or expires_at > now())`,
      [principal.workspace_id, subjectOf(principal.id)],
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
    [principal.workspace_id, subjectOf(principal.id), chain],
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
