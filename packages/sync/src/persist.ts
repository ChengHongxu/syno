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
import { EmptyDocError } from "./errors.js";

export interface PersistDeps {
  pool: Pool;
  registry: OperationRegistry;
  schema: Schema;
}

export interface PersistResult {
  before: number;
  after: number;
  added: number;
  removed: number;
  changed: number;
  changeId: string;
  updatedAt: string;
}

export interface PersistOptions {
  nodeId: string;
  ydoc: Y.Doc;
  principal: OpContext["principal"];
  /** 写入 changes 的说明，默认「协作编辑」 */
  rationale?: string;
}

/**
 * 把协作态投影成块树并提交。
 * 返回 null 表示「无需写入」（内容与已存块树逐块一致）。
 */
export async function persistDocument(
  deps: PersistDeps,
  opts: PersistOptions,
): Promise<PersistResult | null> {
  // authorFallback 只在节点没有 author 属性时兜底（例如从别处粘进来的块）。
  // 有属性的块保留编辑时打上的作者，不被本次会话主体整体覆盖。
  const projected = yDocToTree(opts.ydoc, deps.schema, { authorFallback: opts.principal.id });
  if (projected.root.length === 0) {
    // 空 Y.Doc 不能覆盖已有正文：这通常意味着加载失败，而不是用户删光了
    throw new EmptyDocError(opts.nodeId);
  }

  const ctx = makeContext(deps.pool, opts.principal);
  const loaded = (await deps.registry.execute("node.get", { nodeId: opts.nodeId, includeDoc: true }, ctx)) as {
    node: { updatedAt: string };
    doc: BlockTree | null;
  };

  const before: BlockTree = loaded.doc ?? { version: 1, root: [], blocks: {} };
  const diff = diffTrees(before, projected);
  if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
    return null;
  }

  const out = (await deps.registry.execute(
    "node.setBlocks",
    {
      nodeId: opts.nodeId,
      blocks: treeToInput(projected),
      rationale: opts.rationale ?? "协作编辑",
    },
    ctx,
  )) as { changeId: string; node: { updatedAt: string } };

  return {
    before: diff.before,
    after: diff.after,
    added: diff.added.length,
    removed: diff.removed.length,
    changed: diff.changed.length,
    changeId: out.changeId,
    updatedAt: out.node.updatedAt,
  };
}

export function makeContext(pool: Pool, principal: OpContext["principal"]): OpContext {
  return {
    principal,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: `collab-${Date.now().toString(36)}`,
    audit: { audited: false },
    fromCollab: true,
  };
}
