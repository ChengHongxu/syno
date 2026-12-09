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
import type { Pool } from "pg";
import type { Schema } from "@tiptap/pm/model";
import type { BlockTree } from "@syno/blocks";
import { diffTrees, treeToInput } from "@syno/blocks";
import { yDocToTree } from "@syno/editor";
import type { OpContext, OperationRegistry } from "@syno/operations";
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
  /** 写入 changes 的说明，默认「协作编辑」 */
  rationale?: string;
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
  const loaded = (await deps.registry.execute("node.get", { nodeId: opts.nodeId, includeDoc: true }, ctx)) as {
    node: { updatedAt: string };
    doc: BlockTree | null;
  };

  const before: BlockTree = loaded.doc ?? { version: 1, root: [], blocks: {} };
  const diff = diffTrees(before, projected);
  if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
    return null;
  }

  const rawOut = await deps.registry.execute(
    "node.setBlocks",
    {
      nodeId: opts.nodeId,
      blocks: treeToInput(projected),
      rationale: opts.rationale ?? "协作编辑",
    },
    ctx,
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
