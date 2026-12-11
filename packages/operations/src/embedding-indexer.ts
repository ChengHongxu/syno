import { withReadClient, withSystemRead, withWorkspaceClient } from "@syno/db";
import type { Pool, PoolClient } from "pg";
import { blockText, isBlockTree, treeText, type Block, type BlockTree } from "@syno/blocks";
import { sha256Hex } from "@syno/shared";
import { redactBlockTree } from "./block-acl.js";
import { formatPgVectorLiteral } from "./embeddings.js";
import { recordPropsToPlainText } from "./plain-text.js";
import type { EmbeddingProviderLike } from "./types.js";

const MAX_EMBEDDING_TEXT_CHARS = 6000;

/** Phase 2 H1/H2 语义分块参数：每块约 500 tokens，15% 滑窗重叠，单篇最多 64 块防失控 */
export const CHUNK_MAX_CHARS = 1800;
export const CHUNK_OVERLAP_CHARS = 270;
export const MAX_CHUNKS_PER_DOC = 64;
const EMBED_BATCH_SIZE = 32;

const poolsWithEmbeddingsTable = new WeakSet<Pool>();
const poolsWithChunksTable = new WeakSet<Pool>();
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

/** 运行期探测 node_chunks 表（由 0030 引入）是否存在；仅缓存 true 状态 */
export async function hasNodeChunksTable(c: PoolClient, pool?: Pool): Promise<boolean> {
  if (pool && poolsWithChunksTable.has(pool)) return true;
  const res = await c.query<{ ok: boolean }>(
    "select to_regclass('node_chunks') is not null as ok",
  );
  const ok = Boolean(res.rows[0]?.ok);
  if (ok && pool) poolsWithChunksTable.add(pool);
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

export interface SemanticChunk {
  chunkIndex: number;
  headingPath: string;
  content: string;
}

export interface ChunkBlockTreeOptions {
  maxChars?: number;
  overlapChars?: number;
  maxChunks?: number;
  /** 可选附加纯文本（例如集合记录的结构化 props 文本） */
  extraText?: string;
}

function getBoundaryHeadingLevel(block: Block): 1 | 2 | null {
  if (block.type === "heading") {
    const lv = Number(block.props?.["level"] ?? 1);
    if (lv === 1 || lv === 2) return lv;
    return null;
  }
  if (block.type === "toggle") {
    const lv = Number(block.props?.["level"] ?? 0);
    if (lv === 1 || lv === 2) return lv;
  }
  return null;
}

function formatChunkPrefix(cleanTitle: string, headingPath: string, maxChars: number): string {
  const raw =
    cleanTitle && headingPath
      ? `${cleanTitle} / ${headingPath}\n`
      : cleanTitle
        ? `${cleanTitle}\n`
        : headingPath
          ? `${headingPath}\n`
          : "";
  if (!raw) return "";
  const maxPrefix = Math.max(64, Math.floor(maxChars / 3));
  if (raw.length <= maxPrefix) return raw;
  return `${raw.slice(0, maxPrefix - 1).trimEnd()}\n`;
}

function snapWindowEnd(body: string, start: number, rawEnd: number, minEnd: number): number {
  if (rawEnd >= body.length) return body.length;
  const searchFloor = Math.max(minEnd, rawEnd - Math.floor((rawEnd - start) * 0.1));
  // 优先在换行边界断句，其次在空格或中文句末标点断句
  for (let i = rawEnd; i >= searchFloor; i--) {
    if (body[i] === "\n") return i;
  }
  for (let i = rawEnd; i >= searchFloor; i--) {
    const ch = body[i];
    if (ch === " " || ch === "\t" || ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      return ch === " " || ch === "\t" ? i : i + 1;
    }
  }
  return rawEnd;
}

/**
 * H1/H2 语义分块纯函数：
 * 1. 先剔除所有 `deny_read` 块及其后代子树，确保受限内容绝不进入共享语义块向量；
 * 2. 按文档顺序遍历块树，维护实时标题面包屑（如 `"架构设计 > 权限模型"`），逢 H1/H2 开启新块；
 * 3. 每块附加 `"${title} / ${headingPath}\n"` 语义前缀；
 * 4. 超长章节按滑窗切分（默认 1,800 字、15% = 270 字重叠），单文档上限 64 块。
 */
export function chunkBlockTree(
  title: string,
  doc: unknown,
  hiddenBlockIds?: ReadonlySet<string>,
  opts?: ChunkBlockTreeOptions,
): SemanticChunk[] {
  const maxChars = Math.max(200, opts?.maxChars ?? CHUNK_MAX_CHARS);
  const overlapChars = Math.max(0, Math.min(opts?.overlapChars ?? CHUNK_OVERLAP_CHARS, Math.floor(maxChars / 2)));
  const maxChunks = Math.max(1, opts?.maxChunks ?? MAX_CHUNKS_PER_DOC);

  const cleanTitle = title.replace(/\s+/g, " ").trim();
  const rawTree = isBlockTree(doc) ? doc : null;
  const tree: BlockTree | null =
    rawTree && hiddenBlockIds && hiddenBlockIds.size > 0
      ? redactBlockTree(rawTree, hiddenBlockIds)
      : rawTree;

  interface RawSection {
    headingPath: string;
    headingLevel: 0 | 1 | 2;
    lines: string[];
  }

  const sections: RawSection[] = [];
  let h1: string | null = null;
  let h2: string | null = null;
  let current: RawSection | null = null;

  const currentPath = (): string => [h1, h2].filter(Boolean).join(" > ");

  const flushCurrent = (nextIsChildH2 = false) => {
    if (!current) return;
    const hasBody = current.lines.length > 0;
    // 若一个 H1 下紧跟 H2 且中间没有任何正文，则不产出冗余空壳块（H1 已继承进入 H2 面包屑）
    if (!hasBody && nextIsChildH2 && current.headingLevel === 1) {
      current = null;
      return;
    }
    if (hasBody || current.headingPath) {
      sections.push(current);
    }
    current = null;
  };

  if (tree) {
    const visit = (ids: string[]) => {
      for (const id of ids) {
        const block = tree.blocks[id];
        if (!block) continue;
        const text = blockText(block).replace(/\s+/g, " ").trim();
        const lv = getBoundaryHeadingLevel(block);

        if (lv === 1) {
          flushCurrent(false);
          h1 = text || null;
          h2 = null;
          current = { headingPath: currentPath(), headingLevel: 1, lines: [] };
        } else if (lv === 2) {
          flushCurrent(true);
          h2 = text || null;
          current = { headingPath: currentPath(), headingLevel: 2, lines: [] };
        } else if (text) {
          if (!current) {
            current = { headingPath: currentPath(), headingLevel: 0, lines: [] };
          }
          current.lines.push(text);
        }

        if (block.children.length > 0) {
          visit(block.children);
        }
      }
    };
    visit(tree.root);
    flushCurrent(false);
  }

  const extra = opts?.extraText?.replace(/\s+/g, " ").trim() ?? "";
  if (extra) {
    if (sections.length === 0) {
      sections.push({ headingPath: "", headingLevel: 0, lines: [extra] });
    } else {
      sections[sections.length - 1]!.lines.push(extra);
    }
  }

  if (sections.length === 0) {
    if (!cleanTitle) return [];
    return [
      {
        chunkIndex: 0,
        headingPath: "",
        content: cleanTitle.slice(0, maxChars),
      },
    ];
  }

  const chunks: SemanticChunk[] = [];
  for (const sec of sections) {
    if (chunks.length >= maxChunks) break;
    const prefix = formatChunkPrefix(cleanTitle, sec.headingPath, maxChars);
    const body = sec.lines.join("\n").trim();

    if (!body) {
      const headerOnly = prefix.trim();
      if (headerOnly) {
        chunks.push({
          chunkIndex: chunks.length,
          headingPath: sec.headingPath,
          content: headerOnly.slice(0, maxChars),
        });
      }
      continue;
    }

    if (prefix.length + body.length <= maxChars) {
      chunks.push({
        chunkIndex: chunks.length,
        headingPath: sec.headingPath,
        content: `${prefix}${body}`.trim(),
      });
      continue;
    }

    const windowSize = Math.max(120, maxChars - prefix.length);
    const effectiveOverlap = Math.min(overlapChars, Math.floor(windowSize / 2));
    let start = 0;

    while (start < body.length && chunks.length < maxChunks) {
      const rawEnd = Math.min(body.length, start + windowSize);
      const minAdvanceEnd = Math.min(body.length, start + Math.max(1, windowSize - effectiveOverlap));
      const end = snapWindowEnd(body, start, rawEnd, minAdvanceEnd);
      const slice = body.slice(start, end).trim();
      if (slice) {
        chunks.push({
          chunkIndex: chunks.length,
          headingPath: sec.headingPath,
          content: `${prefix}${slice}`,
        });
      }
      if (end >= body.length) break;
      const nextStart = Math.max(start + 1, end - effectiveOverlap);
      start = nextStart;
    }
  }

  return chunks;
}

/**
 * 组装待向量化纯文本（兼容旧版接口）：先剔除所有 `deny_read` 块及其后代子树，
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

function computeDocChunksHash(model: string, chunks: readonly SemanticChunk[]): string {
  const joined = chunks.map((ch) => `${ch.chunkIndex}\0${ch.headingPath}\0${ch.content}`).join("\u0001");
  return sha256Hex(`v2-chunks\n${model}\n${joined}`);
}

export interface SyncEmbeddingsResult {
  indexed: number;
  skipped: number;
  failed: number;
}

/**
 * 增量扫描待向量化节点（新创建、已修改、未分块或模型切换），
 * 按 H1/H2 语义分块批量生成向量并落库到 `node_chunks`，同时维护 `node_embeddings` 首块摘要向量向后兼容。
 * 遵循 Expand-and-Contract：未执行 0028 时自动返回 0，未执行 0030 时平滑仅写 `node_embeddings`。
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

  type Candidate = {
    id: string;
    workspace_id: string;
    space_id: string;
    type: string;
    title: string;
    doc: unknown;
    props: Record<string, unknown> | null;
    updated_at: Date;
    prev_hash: string | null;
  };
  let pgVectorReady = false;
  let chunksReady = false;
  const denyMap = new Map<string, Set<string>>();

  const readCandidates = async (client: PoolClient): Promise<Candidate[]> => {
    if (!(await hasNodeEmbeddingsTable(client, pool))) {
      return [];
    }
    pgVectorReady = await hasPgVectorColumn(client, pool);
    chunksReady = await hasNodeChunksTable(client, pool);

    const missingChunksCond = chunksReady
      ? `or (e.node_id is not null and not exists (
           select 1 from node_chunks nc
            where nc.node_id = n.id
              and nc.model = $3
         ))`
      : "";

    const { rows } = await client.query<Candidate>(
      `select n.id, n.workspace_id, n.space_id, n.type, n.title, n.doc, n.props, n.updated_at,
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
            ${missingChunksCond}
          )
        order by n.updated_at desc
        limit $4`,
      [opts?.workspaceId ?? null, nodeIdsFilter, provider.model, limit],
    );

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
    return rows;
  };
  const rows = opts?.workspaceId
    ? await withReadClient(pool, opts.workspaceId, readCandidates)
    : await withSystemRead(pool, readCandidates);

  if (rows.length === 0) {
    return { indexed: 0, skipped: 0, failed: 0 };
  }

  const skippedByWorkspace = new Map<string, { empty: string[]; unchanged: string[] }>();
  const toEmbed: Array<{
    row: (typeof rows)[number];
    chunks: SemanticChunk[];
    docHash: string;
  }> = [];
  let skipped = 0;

  for (const row of rows) {
    let skippedNodes = skippedByWorkspace.get(row.workspace_id);
    if (!skippedNodes) {
      skippedNodes = { empty: [], unchanged: [] };
      skippedByWorkspace.set(row.workspace_id, skippedNodes);
    }
    const extraText = recordPropsToPlainText(row.props);
    const chunks = chunkBlockTree(row.title, row.doc, denyMap.get(row.id), {
      extraText: extraText || undefined,
    });
    if (chunks.length === 0) {
      skipped += 1;
      skippedNodes.empty.push(row.id);
      continue;
    }
    const docHash = computeDocChunksHash(provider.model, chunks);
    if (row.prev_hash && row.prev_hash === docHash) {
      skipped += 1;
      skippedNodes.unchanged.push(row.id);
      continue;
    }
    toEmbed.push({ row, chunks, docHash });
  }

  for (const [workspaceId, { empty, unchanged }] of skippedByWorkspace) {
    if (!empty.length && !unchanged.length) continue;
    await withWorkspaceClient(pool, workspaceId, async (c) => {
      if (empty.length) {
        await c.query("delete from node_embeddings where node_id = any($1::text[])", [empty]);
        if (chunksReady) await c.query("delete from node_chunks where node_id = any($1::text[])", [empty]);
      }
      if (unchanged.length) {
        await c.query(
          `update node_embeddings e set updated_at = greatest(now(), n.updated_at)
             from nodes n where e.node_id = n.id and e.node_id = any($1::text[])`,
          [unchanged],
        );
        if (chunksReady) {
          await c.query(
            `update node_chunks nc set updated_at = greatest(now(), n.updated_at)
               from nodes n where nc.node_id = n.id and nc.node_id = any($1::text[])`,
            [unchanged],
          );
        }
      }
    });
  }

  if (toEmbed.length === 0) {
    return { indexed: 0, skipped, failed: 0 };
  }

  // 展平全部待向量化语义分块，按 EMBED_BATCH_SIZE 分批调用 provider.embed
  interface FlatChunkRef {
    nodeIdx: number;
    chunkIdx: number;
    text: string;
  }
  const flatRefs: FlatChunkRef[] = [];
  for (let nodeIdx = 0; nodeIdx < toEmbed.length; nodeIdx++) {
    const item = toEmbed[nodeIdx]!;
    for (let chunkIdx = 0; chunkIdx < item.chunks.length; chunkIdx++) {
      flatRefs.push({
        nodeIdx,
        chunkIdx,
        text: item.chunks[chunkIdx]!.content,
      });
    }
  }

  const nodeVectors: Array<Array<number[] | null>> = toEmbed.map((item) =>
    new Array<number[] | null>(item.chunks.length).fill(null),
  );
  const failedNodes = new Set<number>();

  for (let offset = 0; offset < flatRefs.length; offset += EMBED_BATCH_SIZE) {
    if (opts?.signal?.aborted) {
      for (let j = offset; j < flatRefs.length; j++) {
        failedNodes.add(flatRefs[j]!.nodeIdx);
      }
      break;
    }
    const batch = flatRefs.slice(offset, offset + EMBED_BATCH_SIZE);
    let batchVecs: number[][];
    try {
      batchVecs = await provider.embed(
        batch.map((b) => b.text),
        { signal: opts?.signal },
      );
    } catch {
      for (const b of batch) failedNodes.add(b.nodeIdx);
      continue;
    }
    for (let j = 0; j < batch.length; j++) {
      const ref = batch[j]!;
      const vec = batchVecs[j];
      if (!vec || vec.length === 0) {
        failedNodes.add(ref.nodeIdx);
      } else {
        nodeVectors[ref.nodeIdx]![ref.chunkIdx] = vec;
      }
    }
  }

  let indexed = 0;
  let failed = 0;
  for (let i = 0; i < toEmbed.length; i++) {
    const item = toEmbed[i]!;
    const vecs = nodeVectors[i]!;
    if (failedNodes.has(i) || vecs.some((v) => !v || v.length === 0)) {
      failed += 1;
      continue;
    }

    const summaryVec = vecs[0]!;
    const updatedIso = item.row.updated_at.toISOString();

    await withWorkspaceClient(pool, item.row.workspace_id, async (writeClient) => {
      if (chunksReady) {
        for (let ci = 0; ci < item.chunks.length; ci++) {
          const ch = item.chunks[ci]!;
          const vec = vecs[ci]!;
          const chunkId = `${item.row.id}:${ch.chunkIndex}`;
          const chunkHash = computeEmbeddingContentHash(
            provider.model,
            `${ch.headingPath}\n${ch.content}`,
          );
          await writeClient.query(
            `insert into node_chunks
               (id, node_id, workspace_id, space_id, chunk_index, heading_path, content,
                content_hash, model, dimensions, embedding, updated_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::double precision[], greatest(now(), $12::timestamptz))
             on conflict (id) do update
               set workspace_id = excluded.workspace_id,
                   space_id = excluded.space_id,
                   chunk_index = excluded.chunk_index,
                   heading_path = excluded.heading_path,
                   content = excluded.content,
                   content_hash = excluded.content_hash,
                   model = excluded.model,
                   dimensions = excluded.dimensions,
                   embedding = excluded.embedding,
                   updated_at = greatest(now(), excluded.updated_at)`,
            [
              chunkId,
              item.row.id,
              item.row.workspace_id,
              item.row.space_id,
              ch.chunkIndex,
              ch.headingPath,
              ch.content,
              chunkHash,
              provider.model,
              vec.length,
              vec,
              updatedIso,
            ],
          );
        }
        // 清理文档变短后多余的旧分块
        await writeClient.query(
          "delete from node_chunks where node_id = $1 and chunk_index >= $2",
          [item.row.id, item.chunks.length],
        );
      }

      // 同时将首块摘要向量写入 node_embeddings 保持向后兼容与 blockAcl 失效联动
      if (pgVectorReady) {
        const vecLiteral = formatPgVectorLiteral(summaryVec);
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
            summaryVec.length,
            item.docHash,
            summaryVec,
            vecLiteral,
            updatedIso,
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
            summaryVec.length,
            item.docHash,
            summaryVec,
            updatedIso,
          ],
        );
      }
    });
    indexed += 1;
  }

  return { indexed, skipped, failed };
}
