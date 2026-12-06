import type { Pool, PoolClient } from "pg";
import { isBlockTree, treeText } from "@syno/blocks";
import { sha256Hex } from "@syno/shared";
import { redactBlockTree } from "./block-acl.js";
import { formatPgVectorLiteral } from "./embeddings.js";
import type { EmbeddingProviderLike } from "./types.js";

const MAX_EMBEDDING_TEXT_CHARS = 6000;

const poolsWithEmbeddingsTable = new WeakSet<Pool>();
const poolsWithPgVectorColumn = new WeakMap<Pool, boolean>();

/** 运行期探测 node_embeddings 表（由 0028 引入）是否存在；仅缓存 true 状态 */
export async function hasNodeEmbeddingsTable(c: PoolClient, pool?: Pool): Promise<boolean> {
  if (pool && poolsWithEmbeddingsTable.has(pool)) return true;
  const res = await c.query<{ ok: boolean }>(
    "select to_regclass('node_embeddings') is not null as ok",
  );
  const ok = Boolean(res.rows[0]?.ok);
  if (ok && pool) poolsWithEmbeddingsTable.add(pool);
  return ok;
}

/** 运行期探测 ParadeDB / pgvector 的 vector 扩展列 embedding_vec 是否可用 */
export async function hasPgVectorColumn(c: PoolClient, pool?: Pool): Promise<boolean> {
  if (pool && poolsWithPgVectorColumn.has(pool)) {
    return poolsWithPgVectorColumn.get(pool) === true;
  }
  const hasTable = await hasNodeEmbeddingsTable(c, pool);
  if (!hasTable) {
    if (pool) poolsWithPgVectorColumn.set(pool, false);
    return false;
  }
  const res = await c.query<{ ok: boolean }>(
    `select exists (
       select 1
         from pg_attribute
        where attrelid = 'node_embeddings'::regclass
          and attname = 'embedding_vec'
          and not attisdropped
     ) as ok`,
  );
  const ok = Boolean(res.rows[0]?.ok);
  if (pool) poolsWithPgVectorColumn.set(pool, ok);
  return ok;
}

/**
 * 组装待向量化纯文本：先剔除所有 `deny_read` 块及其后代子树，
 * 避免受限内容被编码进共享向量导致语义召回泄露。
 */
export function buildNodeEmbeddingText(
  title: string,
  doc: unknown,
  denyBlockIds?: ReadonlySet<string>,
): string {
  const rawTree = isBlockTree(doc) ? doc : null;
  const redacted =
    rawTree && denyBlockIds && denyBlockIds.size > 0
      ? redactBlockTree(rawTree, denyBlockIds)
      : rawTree;
  const body = redacted ? treeText(redacted) : "";
  const combined = `${title}\n${body}`.replace(/\s+/g, " ").trim();
  return combined.slice(0, MAX_EMBEDDING_TEXT_CHARS);
}

export function computeEmbeddingContentHash(model: string, text: string): string {
  return sha256Hex(`${model}\n${text}`);
}

export interface SyncEmbeddingsResult {
  indexed: number;
  skipped: number;
  failed: number;
}

/**
 * 增量扫描待向量化节点（新创建、已修改或模型切换）并批量生成向量落库。
 * 遵循 Expand-and-Contract：未执行 0028 时自动返回 0，不抛出异常。
 */
export async function syncPendingNodeEmbeddings(
  pool: Pool,
  provider: EmbeddingProviderLike,
  opts?: {
    workspaceId?: string;
    nodeIds?: string[];
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<SyncEmbeddingsResult> {
  if (opts?.signal?.aborted) {
    return { indexed: 0, skipped: 0, failed: 0 };
  }

  const limit = Math.max(1, Math.min(opts?.limit ?? 32, 200));
  const nodeIdsFilter = opts?.nodeIds && opts.nodeIds.length > 0 ? opts.nodeIds : null;

  const client = await pool.connect();
  let rows: Array<{
    id: string;
    workspace_id: string;
    space_id: string;
    title: string;
    doc: unknown;
    updated_at: Date;
    prev_hash: string | null;
  }> = [];
  let pgVectorReady = false;
  const denyMap = new Map<string, Set<string>>();

  try {
    if (!(await hasNodeEmbeddingsTable(client, pool))) {
      return { indexed: 0, skipped: 0, failed: 0 };
    }
    pgVectorReady = await hasPgVectorColumn(client, pool);

    const res = await client.query<{
      id: string;
      workspace_id: string;
      space_id: string;
      title: string;
      doc: unknown;
      updated_at: Date;
      prev_hash: string | null;
    }>(
      `select n.id, n.workspace_id, n.space_id, n.title, n.doc, n.updated_at,
              e.content_hash as prev_hash
         from nodes n
         left join node_embeddings e on e.node_id = n.id
        where n.deleted_at is null
          and n.type in ('doc', 'record')
          and ($1::text is null or n.workspace_id = $1)
          and ($2::text[] is null or n.id = any($2::text[]))
          and (
            $2::text[] is not null
            or e.node_id is null
            or e.model is distinct from $3
            or n.updated_at > e.updated_at
          )
        order by n.updated_at desc
        limit $4`,
      [opts?.workspaceId ?? null, nodeIdsFilter, provider.model, limit],
    );
    rows = res.rows;

    if (rows.length > 0) {
      const aclRes = await client.query<{ node_id: string; block_id: string }>(
        `select node_id, block_id
           from block_acl
          where node_id = any($1::text[])
            and effect = 'deny_read'`,
        [rows.map((r) => r.id)],
      );
      for (const acl of aclRes.rows) {
        let set = denyMap.get(acl.node_id);
        if (!set) {
          set = new Set();
          denyMap.set(acl.node_id, set);
        }
        set.add(acl.block_id);
      }
    }
  } finally {
    client.release();
  }

  if (rows.length === 0) {
    return { indexed: 0, skipped: 0, failed: 0 };
  }

  const unchangedIds: string[] = [];
  const toEmbed: Array<{
    row: (typeof rows)[number];
    text: string;
    hash: string;
  }> = [];
  let skipped = 0;

  for (const row of rows) {
    const text = buildNodeEmbeddingText(row.title, row.doc, denyMap.get(row.id));
    if (!text) {
      skipped += 1;
      unchangedIds.push(row.id);
      continue;
    }
    const hash = computeEmbeddingContentHash(provider.model, text);
    if (row.prev_hash && row.prev_hash === hash) {
      skipped += 1;
      unchangedIds.push(row.id);
      continue;
    }
    toEmbed.push({ row, text, hash });
  }

  if (unchangedIds.length > 0) {
    await pool
      .query(
        `update node_embeddings e
            set updated_at = greatest(now(), coalesce(n.updated_at, now()))
           from nodes n
          where e.node_id = n.id
            and e.node_id = any($1::text[])`,
        [unchangedIds],
      )
      .catch(() => {});
  }

  if (toEmbed.length === 0) {
    return { indexed: 0, skipped, failed: 0 };
  }

  let vectors: number[][];
  try {
    vectors = await provider.embed(
      toEmbed.map((x) => x.text),
      { signal: opts?.signal },
    );
  } catch {
    return { indexed: 0, skipped, failed: toEmbed.length };
  }

  let indexed = 0;
  let failed = 0;
  const writeClient = await pool.connect();
  try {
    for (let i = 0; i < toEmbed.length; i++) {
      const item = toEmbed[i]!;
      const vec = vectors[i];
      if (!vec || vec.length === 0) {
        failed += 1;
        continue;
      }
      if (pgVectorReady) {
        const vecLiteral = formatPgVectorLiteral(vec);
        await writeClient.query(
          `insert into node_embeddings
             (node_id, workspace_id, space_id, model, dimensions, content_hash, embedding, embedding_vec, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7::double precision[], $8::vector, greatest(now(), $9::timestamptz))
           on conflict (node_id) do update
             set workspace_id = excluded.workspace_id,
                 space_id = excluded.space_id,
                 model = excluded.model,
                 dimensions = excluded.dimensions,
                 content_hash = excluded.content_hash,
                 embedding = excluded.embedding,
                 embedding_vec = excluded.embedding_vec,
                 updated_at = greatest(now(), excluded.updated_at)`,
          [
            item.row.id,
            item.row.workspace_id,
            item.row.space_id,
            provider.model,
            vec.length,
            item.hash,
            vec,
            vecLiteral,
            item.row.updated_at.toISOString(),
          ],
        );
      } else {
        await writeClient.query(
          `insert into node_embeddings
             (node_id, workspace_id, space_id, model, dimensions, content_hash, embedding, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7::double precision[], greatest(now(), $8::timestamptz))
           on conflict (node_id) do update
             set workspace_id = excluded.workspace_id,
                 space_id = excluded.space_id,
                 model = excluded.model,
                 dimensions = excluded.dimensions,
                 content_hash = excluded.content_hash,
                 embedding = excluded.embedding,
                 updated_at = greatest(now(), excluded.updated_at)`,
          [
            item.row.id,
            item.row.workspace_id,
            item.row.space_id,
            provider.model,
            vec.length,
            item.hash,
            vec,
            item.row.updated_at.toISOString(),
          ],
        );
      }
      indexed += 1;
    }
  } finally {
    writeClient.release();
  }

  return { indexed, skipped, failed };
}
