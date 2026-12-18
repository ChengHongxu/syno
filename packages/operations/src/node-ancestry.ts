import type { PoolClient } from "pg";
import type { NodeRow } from "@syno/db";
import { AppError } from "@syno/shared";

// UNION deduplicates nodes reached from several roots and stops cycles without a depth limit.
const ancestrySql = `with recursive ancestry(id, parent_id, space_id) as (
  select id, parent_id, space_id from nodes
   where workspace_id = $1 and id = any($2::text[]) and deleted_at is null
  union
  select n.id, n.parent_id, n.space_id from nodes n
    join ancestry a on n.id = a.parent_id and n.space_id = a.space_id
   where n.workspace_id = $1 and n.deleted_at is null
)`;

type Ancestor = Pick<NodeRow, "id" | "parent_id" | "space_id" | "sensitivity" | "review_state" | "deleted_at">;

export function resolveMoveParentId(input: { parentId?: string | null; spaceId?: string },
  node: Pick<NodeRow, "space_id" | "parent_id">) {
  if (input.parentId !== undefined) return input.parentId;
  return input.spaceId && input.spaceId !== node.space_id ? null : node.parent_id;
}

export async function lockNodesAndAncestors(c: PoolClient, workspaceId: string, roots: string[],
  directIds: string[] = [], mode: "share" | "update" = "share") {
  if (!roots.length && !directIds.length) return [];
  const { rows } = await c.query<Ancestor>(
    `${ancestrySql}
     select n.id, n.parent_id, n.space_id, n.sensitivity, n.review_state, n.deleted_at from nodes n
      where n.workspace_id = $1 and (n.id in (select id from ancestry) or n.id = any($3::text[]))
      order by n.id for ${mode} of n`, [workspaceId, roots, directIds],
  );
  if (roots.length) {
    const current = await c.query<{ id: string }>(`${ancestrySql} select id from ancestry`, [workspaceId, roots]);
    const locked = new Set(rows.map(({ id }) => id));
    if (current.rows.some(({ id }) => !locked.has(id))) {
      throw new AppError("conflict", "目标的上级位置已变更，请重试");
    }
  }
  return rows;
}

export async function isNodeOrSpacePubliclyShared(c: PoolClient, workspaceId: string, nodeId: string | null,
  spaceId: string, lockShare = false): Promise<boolean> {
  const { rowCount } = await c.query(
    `${ancestrySql}
     select 1 from share_links sl
      where sl.workspace_id = $1 and sl.revoked_at is null and (sl.expires_at is null or sl.expires_at > now())
        and ((sl.target_type = 'space' and sl.target_id = $3)
          or (sl.target_type = 'node' and (sl.target_id = ($2::text[])[1]
            or (sl.include_children and sl.target_id in (select id from ancestry)))))
      limit 1 ${lockShare ? "for share of sl" : ""}`, [workspaceId, nodeId ? [nodeId] : [], spaceId],
  );
  return !!rowCount;
}
