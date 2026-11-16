import type { PoolClient } from "pg";
import { AppError } from "@syno/shared";
import type { PrincipalRow } from "@syno/db";
import { RELATION_RANK, type Relation, type Target } from "./types.js";

export function subjectOf(principalId: string): string {
  return `principal:${principalId}`;
}

/**
 * 权限判定：沿 node → space → workspace 向上查找。
 * 这是 Zanzibar 继承链的 M0 版本（固定三级、无组嵌套）。
 * 深度 > 3 或需要 userset 时，改成递归 CTE 或换 OpenFGA——数据形状已经对齐。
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

  let chain: string[];
  if (target.type === "workspace") {
    chain = [`workspace:${target.id}`];
  } else if (target.type === "space") {
    const space = await c.query<{ workspace_id: string }>(
      "select workspace_id from spaces where id = $1",
      [target.id],
    );
    const ws = space.rows[0]?.workspace_id;
    if (!ws) throw new AppError("not_found", "空间不存在");
    chain = [`space:${target.id}`, `workspace:${ws}`];
  } else {
    const node = await c.query<{ workspace_id: string; space_id: string; deleted_at: Date | null }>(
      "select workspace_id, space_id, deleted_at from nodes where id = $1",
      [target.id],
    );
    const row = node.rows[0];
    if (!row) throw new AppError("not_found", "节点不存在");
    if (row.deleted_at && !target.includeDeleted) throw new AppError("not_found", "节点已删除");
    chain = [`node:${target.id}`, `space:${row.space_id}`, `workspace:${row.workspace_id}`];
  }

  const res = await c.query<{ relation: Relation }>(
    `select relation from grants
      where workspace_id = $1 and subject = $2 and object = any($3::text[])
        and (expires_at is null or expires_at > now())`,
    [principal.workspace_id, subjectOf(principal.id), chain],
  );

  const need = RELATION_RANK[needed];
  const ok = res.rows.some((r) => RELATION_RANK[r.relation] >= need);
  if (!ok) {
    throw new AppError("forbidden", `需要 ${needed} 权限`, {
      target: `${target.type}:${target.id}`,
      required: needed,
      granted: res.rows.map((r) => r.relation),
    });
  }
}
