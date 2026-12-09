/**
 * 提案部分接受（Partial Acceptance）规划器与载荷裁剪器。
 *
 * 支持两个层级的勾选粒度：
 * 1. 多变更提案（proposal.create 打包的多条 change）：按 changeId 整条勾选或跳过。
 * 2. 单条可拆分变更（node.patchBlocks / record.update / collection.updateSchema）：
 *    按 itemKeys（补丁下标、字段 ID、字段增删改键）只重放人类勾选的子集。
 *
 * 若调用方传入的 selections 实际上覆盖了提案的全部变更与全部子项，自动归一为完整批准（isPartial = false）。
 */

import { AppError } from "@syno/shared";
import type { ChangeRow, PrincipalRow, ProposalResolution } from "@syno/db";
import type { PoolClient } from "pg";
import {
  CollectionSchemaSchema,
  hasOptionStyleDiff,
  sameFieldValueShape,
  type CollectionField,
} from "./ops/collections.js";
import { describeChange, type ChangeDescription } from "./proposal-describe.js";

export interface ProposalSelection {
  changeId: string;
  /** 省略表示整条 change 全部接受；提供时仅接受该列表中的子项 key */
  itemKeys?: string[];
}

export interface PlannedExecution {
  change: ChangeRow;
  payload: Record<string, unknown>;
}

export interface ExecutionPlan {
  isPartial: boolean;
  executions: PlannedExecution[];
  resolution: ProposalResolution | null;
}

/** 纯函数：按补丁下标裁剪 node.patchBlocks 载荷，保持原补丁相对顺序 */
export function narrowPatchBlocksPayload(
  payload: Record<string, unknown>,
  selectedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const patches = Array.isArray(payload.patches) ? payload.patches : [];
  const narrowed = patches.filter((_, idx) => selectedKeys.has(String(idx)));
  if (narrowed.length === 0) {
    throw new AppError("bad_request", "块级补丁裁剪后为空，至少需保留 1 条补丁");
  }
  return { ...payload, patches: narrowed };
}

/** 纯函数：按字段 ID 裁剪 record.update 载荷 */
export function narrowRecordUpdatePayload(
  payload: Record<string, unknown>,
  selectedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const rawValues = (payload.values ?? {}) as Record<string, unknown>;
  const narrowedValues = Object.fromEntries(
    Object.entries(rawValues).filter(([k]) => selectedKeys.has(k)),
  );
  if (Object.keys(narrowedValues).length === 0) {
    throw new AppError("bad_request", "记录更新裁剪后为空，至少需保留 1 个字段修改");
  }
  return { ...payload, values: narrowedValues };
}

function isFieldModified(oldF: CollectionField, newF: CollectionField): boolean {
  return (
    oldF.name !== newF.name ||
    !sameFieldValueShape(oldF, newF) ||
    hasOptionStyleDiff(oldF, newF) ||
    Boolean(oldF.sensitive) !== Boolean(newF.sensitive) ||
    Boolean(oldF.hidden) !== Boolean(newF.hidden)
  );
}

/**
 * 纯函数：按 remove:<id> / add:<id> / mod:<id> 裁剪集合 schema 变更。
 * - 未勾选 remove:<id> → 保留原集合中的该列（避免删列丢数据）
 * - 未勾选 mod:<id>    → 保留原集合中的旧列定义
 * - 未勾选 add:<id>    → 不新增该列
 */
export function narrowUpdateSchemaFields(
  before: CollectionField[],
  after: CollectionField[],
  selectedKeys: ReadonlySet<string>,
): CollectionField[] {
  const oldById = new Map(before.map((f) => [f.id, f]));
  const afterById = new Map(after.map((f) => [f.id, f]));
  const out: CollectionField[] = [];

  for (const bf of before) {
    const af = afterById.get(bf.id);
    if (!af) {
      // 原方案拟删除该字段：仅当勾选了 remove:<id> 才真正删除，否则原样保留
      if (!selectedKeys.has(`remove:${bf.id}`)) {
        out.push(bf);
      }
      continue;
    }
    if (isFieldModified(bf, af)) {
      out.push(selectedKeys.has(`mod:${bf.id}`) ? af : bf);
    } else {
      out.push(af);
    }
  }

  for (const af of after) {
    if (!oldById.has(af.id) && selectedKeys.has(`add:${af.id}`)) {
      out.push(af);
    }
  }

  if (out.length === 0) {
    throw new AppError("bad_request", "集合至少需要保留 1 个字段");
  }
  return out;
}

async function narrowChangePayload(
  c: PoolClient,
  op: string,
  payload: Record<string, unknown>,
  selectedKeys: ReadonlySet<string>,
): Promise<Record<string, unknown>> {
  switch (op) {
    case "node.patchBlocks":
      return narrowPatchBlocksPayload(payload, selectedKeys);
    case "record.update":
      return narrowRecordUpdatePayload(payload, selectedKeys);
    case "collection.updateSchema": {
      const colId = typeof payload.collectionId === "string" ? payload.collectionId : "";
      const colRes = await c.query<{ props: Record<string, unknown> }>(
        "select props from nodes where id = $1",
        [colId],
      );
      const before = CollectionSchemaSchema.safeParse(colRes.rows[0]?.props?.schema).data?.fields ?? [];
      const parsedAfter = CollectionSchemaSchema.safeParse({ fields: payload.fields });
      if (!parsedAfter.success) {
        throw new AppError("bad_request", "待审集合字段定义格式无效");
      }
      const fields = narrowUpdateSchemaFields(before, parsedAfter.data.fields, selectedKeys);
      return { ...payload, fields };
    }
    default:
      throw new AppError("bad_request", `操作 ${op} 不支持按子项拆分接受`);
  }
}

function summarizeAtomicChange(desc: ChangeDescription): string {
  const main =
    desc.effects.find((e) => e.kind !== "warn" && e.kind !== "info")?.text ??
    desc.effects[0]?.text ??
    desc.op;
  return formatWithTarget(desc, main, false);
}

function formatWithTarget(desc: ChangeDescription, text: string, multiChange: boolean): string {
  if (!multiChange || !desc.targetTitle || text.includes(desc.targetTitle)) {
    return text;
  }
  return `${desc.targetTitle} · ${text}`;
}

export async function planProposalExecution(
  c: PoolClient,
  workspaceId: string,
  viewerSubject: string,
  pendingChanges: ChangeRow[],
  selections?: ProposalSelection[],
  viewerPrincipal?: PrincipalRow,
): Promise<ExecutionPlan> {
  if (!selections) {
    return {
      isPartial: false,
      executions: pendingChanges.map((change) => ({ change, payload: change.payload })),
      resolution: null,
    };
  }

  if (selections.length === 0) {
    throw new AppError("bad_request", "至少需要选择 1 项要执行的变更；若全部不接受请调用拒绝提案");
  }

  const pendingById = new Map(pendingChanges.map((ch) => [ch.id, ch]));
  const selByChangeId = new Map<string, ProposalSelection>();
  for (const sel of selections) {
    if (!pendingById.has(sel.changeId)) {
      throw new AppError("bad_request", `变更条目 ${sel.changeId} 不属于当前待审提案`);
    }
    if (selByChangeId.has(sel.changeId)) {
      throw new AppError("bad_request", `变更条目 ${sel.changeId} 重复传入`);
    }
    selByChangeId.set(sel.changeId, sel);
  }

  const multiChange = pendingChanges.length > 1;
  const x = { c, workspaceId, viewerSubject, ...(viewerPrincipal ? { viewerPrincipal } : {}) };
  const executions: PlannedExecution[] = [];
  const acceptedItems: string[] = [];
  const skippedItems: string[] = [];

  for (const ch of pendingChanges) {
    const desc = await describeChange(x, ch.op, ch.payload ?? {}, ch.id);
    const sel = selByChangeId.get(ch.id);

    if (!sel) {
      if (desc.items && desc.items.length >= 2) {
        for (const it of desc.items) {
          skippedItems.push(formatWithTarget(desc, it.text, multiChange));
        }
      } else {
        skippedItems.push(summarizeAtomicChange(desc));
      }
      continue;
    }

    if (!sel.itemKeys) {
      if (desc.items && desc.items.length >= 2) {
        for (const it of desc.items) {
          acceptedItems.push(formatWithTarget(desc, it.text, multiChange));
        }
      } else {
        acceptedItems.push(summarizeAtomicChange(desc));
      }
      executions.push({ change: ch, payload: ch.payload });
      continue;
    }

    // 传入了 itemKeys：必须是可拆分的变更（desc.items.length >= 2）
    if (!desc.items || desc.items.length < 2) {
      throw new AppError("bad_request", `操作 ${ch.op} 不支持按子项拆分，请整条勾选或取消`);
    }

    const validKeys = new Set(desc.items.map((it) => it.key));
    const chosenKeys = new Set<string>();
    for (const k of sel.itemKeys) {
      if (!validKeys.has(k)) {
        throw new AppError("bad_request", `无效的变更子项标识: ${k}`);
      }
      chosenKeys.add(k);
    }
    if (chosenKeys.size === 0) {
      throw new AppError("bad_request", "被选中的变更至少需保留 1 个子项");
    }

    for (const it of desc.items) {
      const line = formatWithTarget(desc, it.text, multiChange);
      if (chosenKeys.has(it.key)) acceptedItems.push(line);
      else skippedItems.push(line);
    }

    if (chosenKeys.size === desc.items.length) {
      executions.push({ change: ch, payload: ch.payload });
    } else {
      const narrowed = await narrowChangePayload(c, ch.op, ch.payload, chosenKeys);
      executions.push({ change: ch, payload: narrowed });
    }
  }

  if (executions.length === 0) {
    throw new AppError("bad_request", "至少需要选择 1 项要执行的变更；若全部不接受请调用拒绝提案");
  }

  if (skippedItems.length === 0) {
    return {
      isPartial: false,
      executions,
      resolution: null,
    };
  }

  return {
    isPartial: true,
    executions,
    resolution: {
      acceptedCount: acceptedItems.length,
      skippedCount: skippedItems.length,
      acceptedItems,
      skippedItems,
    },
  };
}
