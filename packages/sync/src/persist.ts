/**
 * 落库管线：Y.Doc → 块树 → 块级 diff → node.setBlocks（带审计）。
 *
 * 三条不可妥协的规则：
 * 1. 增量必须走 OperationRegistry，不能直接写 nodes 表——
 *    否则协作编辑会绕开审计，人类改的和 Agent 改的就分不清了。
 * 2. 没有变化就不写。onStoreDocument 每 2 秒触发一次，
 *    空 diff 也记一条 change 会让审计变成噪音。
 * 3. 块级 author 显式带进 setBlocks。PM 节点的 author 属性记录了
 *    「这块是谁敲的」，落库时不能被会话主体整体覆盖。
 */
import * as Y from "yjs";
import type { Pool, PoolClient } from "pg";
import { tx, setWorkspaceContext } from "@syno/db";
import type { Schema } from "@tiptap/pm/model";
import type { BlockTree } from "@syno/blocks";
import { diffTrees, treeToInput } from "@syno/blocks";
import { yDocToTree } from "@syno/editor";
import { loadEffectiveBlockRestrictions, resolveNodeAccessSummary, type OpContext, type OperationRegistry } from "@syno/operations";
import { AppError } from "@syno/shared";
import { EmptyDocError } from "./errors.js";

export interface PersistDeps {
  pool: Pool;
  registry: OperationRegistry;
  schema: Schema;
}

export interface PersistProposalSummary {
  id: string;
  status: string;
  riskClass?: number;
  baseRisk?: number;
  riskReasons?: string[];
  message?: string;
}

export interface PersistAppliedResult {
  persisted: true;
  before: number;
  after: number;
  added: number;
  removed: number;
  changed: number;
  changeId: string;
  updatedAt: string;
}

export interface PersistDivertedResult {
  persisted: false;
  rejected: true;
  proposal: PersistProposalSummary;
  before: number;
  after: number;
  added: number;
  removed: number;
  changed: number;
  changeId: null;
  updatedAt: null;
}

export type PersistResult = PersistAppliedResult | PersistDivertedResult;

export interface PersistOptions {
  nodeId: string;
  ydoc: Y.Doc;
  principal: OpContext["principal"];
  /** 触发协作连接的凭据 ID（可选，用于审计溯源） */
  credentialId?: string | null;
  sessionTokenHash?: string;
  writers?: CollabWriter[];
  snapshotUpdate?: Uint8Array;
  expectedUpdatedAt?: string;
  /** 写入 changes 的说明，默认「协作编辑」 */
  rationale?: string;
}

export interface CollabWriter {
  principal: OpContext["principal"];
  credentialId: string;
  sessionTokenHash?: string;
}

export async function revalidateCollabAccess(c: PoolClient, writer: CollabWriter, nodeId: string, write: boolean) {
  const { principal, credentialId, sessionTokenHash } = writer;
  const result = await c.query<OpContext["principal"]>(
    `select p.* from credentials cr join principals p on p.id = cr.principal_id
      where cr.id = $1 and p.id = $2 and p.workspace_id = $3 and p.status = 'active'
        and cr.revoked_at is null and (cr.expires_at is null or cr.expires_at > clock_timestamp())
        and (coalesce(cr.inactivity_days, 0) <= 0 or coalesce(cr.last_used_at, cr.created_at) +
             cr.inactivity_days * interval '1 day' > clock_timestamp())
        and (cr.kind <> 'oauth' or exists (select 1 from oauth_tokens ot
             where ot.credential_id = cr.id and ot.revoked_at is null))
        and (cr.kind not in ('password', 'sso') or exists (select 1 from human_sessions hs
             where hs.credential_id = cr.id and hs.principal_id = p.id and hs.session_token_hash = $4
               and hs.revoked_at is null and hs.expires_at > clock_timestamp()))`,
    [credentialId, principal.id, principal.workspace_id, sessionTokenHash ?? null],
  );
  const fresh = result.rows[0];
  if (!fresh) throw new AppError("forbidden", "协作凭据或主体已失效");
  const access = await resolveNodeAccessSummary(c, fresh, nodeId);
  if (!access.canView || access.deleted || (write && (!access.canEdit || fresh.kind !== "human"))) {
    throw new AppError("forbidden", "当前协作权限已失效");
  }
  const restrictions = await loadEffectiveBlockRestrictions(c, fresh, nodeId, {
    knownHumanOwner: fresh.kind === "human" && access.isOwner,
  });
  if (restrictions.denyRead.size || (write && restrictions.denyWrite.size)) {
    throw new AppError("forbidden", "当前节点包含受限块，协作权限已失效");
  }
}

function isProposalOutput(val: unknown): val is { proposal: PersistProposalSummary } {
  if (!val || typeof val !== "object") return false;
  const p = (val as { proposal?: unknown }).proposal;
  return Boolean(p && typeof p === "object" && typeof (p as { id?: unknown }).id === "string");
}

function isAppliedSetBlocksOutput(
  val: unknown,
): val is { changeId: string; node: { updatedAt: string } } {
  if (!val || typeof val !== "object") return false;
  const v = val as { changeId?: unknown; node?: unknown };
  return (
    typeof v.changeId === "string" &&
    Boolean(
      v.node &&
        typeof v.node === "object" &&
        typeof (v.node as { updatedAt?: unknown }).updatedAt === "string",
    )
  );
}

/**
 * 把协作态投影成块树并提交。
 * 返回 null 表示「无需写入」（内容与块元数据均与已存块树逐块一致）。
 * 若 node.setBlocks 被风险引擎分流为待审批提案，安全返回 `{ persisted: false, rejected: true, proposal, ... }`，
 * 绝不崩溃或把未批准内容当成已落库。
 */
export async function persistDocument(
  deps: PersistDeps,
  opts: PersistOptions,
): Promise<PersistResult | null> {
  // authorFallback 只在节点没有 author 属性时兜底（例如从别处粘进来的块）。
  // 有属性的块保留编辑时打上的作者、lastEdit 与 provenance，不被本次会话主体整体覆盖。
  const projected = yDocToTree(opts.ydoc, deps.schema, { authorFallback: opts.principal.id });
  if (projected.root.length === 0) {
    // 空 Y.Doc 不能覆盖已有正文：这通常意味着加载失败，而不是用户删光了
    throw new EmptyDocError(opts.nodeId);
  }

  const ctx = makeContext(deps.pool, opts.principal, opts.credentialId ?? null);
  if (!opts.credentialId) throw new AppError("forbidden", "协作写入需要有效凭据");
  const writers = opts.writers ?? [];
  const revalidate = async (c: PoolClient) => {
    await revalidateCollabAccess(c, {
      principal: opts.principal, credentialId: opts.credentialId!, sessionTokenHash: opts.sessionTokenHash,
    }, opts.nodeId, true);
    for (const writer of writers) {
      if (writer.credentialId === opts.credentialId && writer.sessionTokenHash === opts.sessionTokenHash) continue;
      await revalidateCollabAccess(c, writer, opts.nodeId, true);
    }
  };
  // The node write uses these callbacks inside its own row-locked transaction.
  const writeSnapshot = async (c: PoolClient) => {
    await revalidate(c);
    if (!opts.snapshotUpdate) return;
    await c.query(
      `insert into node_collab (node_id, workspace_id, state, last_editor, updated_at)
       values ($1, $2, $3, $4, clock_timestamp()) on conflict (node_id) do update
       set state = excluded.state, last_editor = excluded.last_editor, updated_at = excluded.updated_at`,
      [opts.nodeId, opts.principal.workspace_id, Buffer.from(opts.snapshotUpdate), opts.principal.id],
    );
  };
  await tx(deps.pool, async (c) => {
    await setWorkspaceContext(c, opts.principal.workspace_id);
    await revalidate(c);
  });
  const loaded = (await deps.registry.execute("node.get", { nodeId: opts.nodeId, includeDoc: true }, ctx)) as {
    node: { updatedAt: string };
    doc: BlockTree | null;
  };
  if (opts.expectedUpdatedAt && loaded.node.updatedAt !== opts.expectedUpdatedAt) {
    throw new AppError("conflict", "协作基线已变更，文档需要重新同步");
  }

  const before: BlockTree = loaded.doc ?? { version: 1, root: [], blocks: {} };
  const diff = diffTrees(before, projected);
  if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
    if (opts.snapshotUpdate) {
      await tx(deps.pool, async (c) => {
        await setWorkspaceContext(c, opts.principal.workspace_id);
        const version = await c.query<{ updated_at: Date }>(
          "select updated_at from nodes where id = $1 and workspace_id = $2 and deleted_at is null for update",
          [opts.nodeId, opts.principal.workspace_id],
        );
        if (version.rows[0]?.updated_at.toISOString() !== loaded.node.updatedAt) {
          throw new AppError("conflict", "文档已在其他会话修改");
        }
        await writeSnapshot(c);
      });
    }
    return null;
  }

  const rawOut = await deps.registry.execute(
    "node.setBlocks",
    {
      nodeId: opts.nodeId,
      blocks: treeToInput(projected),
      expectedUpdatedAt: loaded.node.updatedAt,
      rationale: opts.rationale ?? "协作编辑",
    },
    Object.assign(ctx, { beforeCollabWrite: revalidate, afterCollabWrite: writeSnapshot }),
  );

  if (isProposalOutput(rawOut)) {
    return {
      persisted: false,
      rejected: true,
      proposal: rawOut.proposal,
      before: diff.before,
      after: diff.after,
      added: diff.added.length,
      removed: diff.removed.length,
      changed: diff.changed.length,
      changeId: null,
      updatedAt: null,
    };
  }

  if (!isAppliedSetBlocksOutput(rawOut)) {
    throw new AppError("internal", "node.setBlocks 返回了未预期的结果格式");
  }

  return {
    persisted: true,
    before: diff.before,
    after: diff.after,
    added: diff.added.length,
    removed: diff.removed.length,
    changed: diff.changed.length,
    changeId: rawOut.changeId,
    updatedAt: rawOut.node.updatedAt,
  };
}

export function makeContext(
  pool: Pool,
  principal: OpContext["principal"],
  credentialId: string | null = null,
): OpContext {
  return {
    principal,
    credentialId,
    sessionId: null,
    pool,
    traceId: `collab-${Date.now().toString(36)}`,
    audit: { audited: false },
    fromCollab: true,
  };
}
