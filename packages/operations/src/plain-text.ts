import type { Pool, PoolClient } from "pg";

/**
 * 运行期检测 nodes.plain_text（由迁移 0027 引入）是否存在。
 *
 * Expand-and-Contract 滚动升级或旧快照演练期间，新代码可能暂时运行在尚未执行 0027 的库上；
 * 一旦检测到列存在，便按 Pool 维度永久缓存（后续零额外 SQL 开销）。
 */
const poolsWithPlainText = new WeakSet<Pool>();

export async function hasNodesPlainTextColumn(c: PoolClient, pool?: Pool): Promise<boolean> {
  if (pool && poolsWithPlainText.has(pool)) return true;
  const res = await c.query<{ exists: boolean }>(
    `select exists (
       select 1
         from pg_attribute
        where attrelid = 'nodes'::regclass
          and attname = 'plain_text'
          and not attisdropped
     ) as exists`,
  );
  const ok = Boolean(res.rows[0]?.exists);
  if (ok && pool) poolsWithPlainText.add(pool);
  return ok;
}
