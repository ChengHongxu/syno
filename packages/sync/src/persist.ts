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
import { tx, setWorkspaceContext, withReadClient } from "@syno/db";
import type { Schema } from "@tiptap/pm/model";
import type { BlockTree } from "@syno/blocks";
import { diffTrees, EMPTY_TREE, isBlockTree, treeToInput } from "@syno/blocks";
import { yDocToTree } from "@syno/editor";
import { loadEffectiveBlockRestrictions, resolveNodeAccessSummary, type OpContext, type OperationRegistry } from "@syno/operations";
import { AppError, canonicalJson, sha256Hex } from "@syno/shared";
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
  docHash: string;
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
  expectedDocHash?: string;
  actByPrincipal?: OpContext["actByPrincipal"];
  /** 写入 changes 的说明，默认「协作编辑」 */
  rationale?: string;
}

export interface CollabWriter {
  principal: OpContext["principal"];
  credentialId: string;
  sessionTokenHash?: string;
  actByPrincipal?: OpContext["actByPrincipal"];
}

export function collabDocHash(doc: unknown): string {
  return sha256Hex(canonicalJson(isBlockTree(doc) ? doc : EMPTY_TREE));
}

export class CollabWriterRevoked extends AppError {
  constructor(
    readonly writer: CollabWriter,
    readonly reason: "syno:auth-denied" | "syno:acl-denied" = "syno:acl-denied",
  ) {
    super("forbidden", "协作凭据、主体或文档权限已失效");
  }
}

export async function revalidateCollabAccess(c: PoolClient, writer: CollabWriter, nodeId: string, write: boolean) {
  const { principal, credentialId, sessionTokenHash, actByPrincipal } = writer;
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
  if (!fresh) throw new CollabWriterRevoked(writer, "syno:auth-denied");
  const principals = [fresh];
  if (actByPrincipal && actByPrincipal.id !== fresh.id) {
    const delegate = await c.query<OpContext["principal"]>(
      "select * from principals where id = $1 and workspace_id = $2 and status = 'active'",
      [actByPrincipal.id, fresh.workspace_id],
    );
    if (!delegate.rows[0]) throw new CollabWriterRevoked(writer, "syno:auth-denied");
    principals.push(delegate.rows[0]);
  }
  for (const subject of principals) {
    const access = await resolveNodeAccessSummary(c, subject, nodeId);
    if (!access.canView || access.deleted || (write && (!access.canEdit || subject.kind !== "human"))) {
      throw new CollabWriterRevoked(writer);
    }
    const restrictions = await loadEffectiveBlockRestrictions(c, subject, nodeId, {
      knownHumanOwner: subject.kind === "human" && access.isOwner,
    });
    if (restrictions.denyRead.size || (write && restrictions.denyWrite.size)) {
      throw new CollabWriterRevoked(writer);
    }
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

  if (!opts.credentialId) throw new AppError("forbidden", "协作写入需要有效凭据");
  const ctx = makeContext(deps.pool, opts.principal, opts.credentialId);
  ctx.actByPrincipal = opts.actByPrincipal;
  const currentWriter: CollabWriter = { ...opts, credentialId: opts.credentialId };
  if (opts.principal.kind !== "human") throw new CollabWriterRevoked(currentWriter);
  const writers = new Map<string, CollabWriter>();
  for (const writer of [...(opts.writers ?? []), currentWriter]) {
    writers.set(collabWriterKey(writer), writer);
  }
  const workspaceId = opts.principal.workspace_id;
  const revalidate = async (c: PoolClient) => {
    for (const writer of writers.values()) await revalidateCollabAccess(c, writer, opts.nodeId, true);
  };
  let docHash = collabDocHash(projected);
  const writeSnapshot = async (c: PoolClient, savedDoc?: BlockTree) => {
    if (savedDoc) docHash = collabDocHash(savedDoc);
    if (!opts.snapshotUpdate) return;
    await c.query(
      `insert into node_collab (node_id, workspace_id, state, last_editor, updated_at)
       values ($1, $2, $3, $4, clock_timestamp()) on conflict (node_id) do update
       set state = excluded.state, last_editor = excluded.last_editor, updated_at = excluded.updated_at`,
      [opts.nodeId, workspaceId, Buffer.from(opts.snapshotUpdate), opts.principal.id],
    );
  };
  const readDoc = (c: PoolClient, lock = false) => c.query<{ doc: unknown }>(
    `select doc from nodes where id = $1 and workspace_id = $2 and deleted_at is null ${lock ? "for update" : ""}`,
    [opts.nodeId, workspaceId],
  );
  const loaded = (await withReadClient(deps.pool, workspaceId, readDoc)).rows[0];
  if (!loaded) throw new CollabWriterRevoked(currentWriter);
  const before: BlockTree = isBlockTree(loaded.doc) ? loaded.doc : EMPTY_TREE;
  const expected = opts.expectedDocHash ?? collabDocHash(before);
  const assertSameDoc = (value: unknown) => {
    if (collabDocHash(value) !== expected) throw new AppError("conflict", "协作正文基线已变更，文档需要重新同步");
  };
  assertSameDoc(before);
  const diff = diffTrees(before, projected);
  if (collabDocHash(projected) === expected) {
    await tx(deps.pool, async (c) => {
      await setWorkspaceContext(c, workspaceId);
      const current = (await readDoc(c, true)).rows[0];
      if (!current) throw new CollabWriterRevoked(currentWriter);
      await revalidate(c);
      assertSameDoc(current.doc);
      await writeSnapshot(c);
    });
    return null;
  }

  const rawOut = await deps.registry.execute(
    "node.setBlocks",
    {
      nodeId: opts.nodeId,
      blocks: treeToInput(projected),
      rationale: opts.rationale ?? "协作编辑",
    },
    Object.assign(ctx, {
      beforeCollabWrite: async (c: PoolClient, liveDoc: unknown) => {
        await revalidate(c);
        assertSameDoc(liveDoc);
      },
      afterCollabWrite: writeSnapshot,
    }),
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
    docHash,
  };
}

export function collabWriterKey(writer: CollabWriter): string {
  return `${writer.credentialId}:${writer.sessionTokenHash ?? ""}:${writer.actByPrincipal?.id ?? ""}`;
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
