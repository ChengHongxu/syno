/**
 * 风险分级引擎（架构 §6.3、产品论证 §2.3、路线图 M3）。
 *
 * 核心公式：
 *   risk = max(baseRisk[op], sensitivity[target], blastRadius(changes), reversibility)
 *
 * 设计约束：
 * 1. 调用方（含 MCP tool annotations）声明的风险不可信，一律在服务端事务内根据
 *    真实资源状态与参数重新计算。
 * 2. 只读操作（baseRisk === 0）永远为 L0，不查询额外表，也不被抬升。
 * 3. 纯判定逻辑拆在 computeRisk(signals) 中，不依赖数据库，便于穷举单测；
 *    数据库信号采集集中在 assessOpRisk(c, op, input, ctx) 中。
 * 4. 同时产出可读的中文原因列表 reasons，写入 proposals.risk_reasons 并透传给收件箱与 Agent，
 *    让审阅人一眼看清「为什么这条操作是 L3 / 为什么从 L1 抬升到了 L3」。
 */

import type { PoolClient } from "pg";
import type { Sensitivity } from "@syno/db";
import {
  diffTrees,
  EMPTY_TREE,
  isBlockTree,
  normalizeTree,
  patchTree,
  preserveUnchangedBlockMetadata,
  type BlockPatch,
  type BlockTree,
  type InputBlock,
} from "@syno/blocks";
import type { AnyOp, OpContext, RiskClass, Target } from "./types.js";
import { descendantCount, quoteName } from "./proposal-title.js";
import { isNodeOrSpacePubliclyShared } from "./node-ancestry.js";
import { SensitivitySchema } from "./policy.js";
import { findJournalWriteDestination, type JournalRequest } from "./ops/journal.js";
import {
  CollectionSchemaSchema,
  convertFieldValue,
  extractDateStart,
  isDateFieldValue,
  loadRecordPrimaryTextField,
  sameFieldValueShape,
  type CollectionField,
} from "./ops/collections.js";

/** 被 ≥ 3 篇未删除文档引用视为高引用节点，修改/移动/重命名/删除均升至 L3 */
export const HIGH_BACKLINK_THRESHOLD = 3;
/** 单次删除已有块数达阈值 → 影响面升一级 */
export const BLAST_REMOVED_BLOCKS_THRESHOLD = 5;
/** 单次改动（删除 + 修改）已有块数达阈值 → 影响面升一级 */
export const BLAST_MUTATED_BLOCKS_THRESHOLD = 8;
/** 单次总变更（新增 + 删除 + 修改）块数达阈值 → 影响面升一级 */
export const BLAST_TOTAL_BLOCKS_THRESHOLD = 20;
/** 移动/删除连带子孙节点数达阈值 → 影响面升一级 */
export const BLAST_SUBTREE_MOVE_THRESHOLD = 3;
/** 修改集合字段结构波及的现有记录数达阈值 → 升至 L3 */
export const BLAST_SCHEMA_RECORDS_THRESHOLD = 10;

export interface RiskSignals {
  opName: string;
  baseRisk: RiskClass;
  /** OpDef.reversible 静态声明 */
  opReversible: boolean;
  /** 动态不可逆原因（如删列抹除已有记录数据、删正被引用的文件） */
  irreversibleReason?: string | null;

  /* ── 资源敏感度 ── */
  /** 引用目标节点的未删除文档篇数（不含自引用） */
  backlinkCount?: number;
  /** 目标节点（或记录所属集合）是否已标记为 verified */
  isVerified?: boolean;
  targetSensitivity?: Sensitivity;
  /** 目标节点或其所属空间/祖先目录是否处于有效公开分享范围 */
  isPubliclyShared?: boolean;
  /** 触及的敏感字段显示名列表 */
  touchedSensitiveFields?: string[];
  /** 是否正在解锁已锁定页面 */
  unlockingLockedPage?: boolean;

  /* ── 影响面 ── */
  removedBlocks?: number;
  changedBlocks?: number;
  addedBlocks?: number;
  descendantCount?: number;
  mutatedSchemaFields?: number;
  collectionRecordCount?: number;
}

export interface RiskAssessment {
  risk: RiskClass;
  baseRisk: RiskClass;
  elevated: boolean;
  reasons: string[];
  proposalDestination?: { spaceId: string; collectionId: string } | { spaceId: string; createCollection: true };
}

function maxRisk(a: RiskClass, b: number): RiskClass {
  const clamped = Math.min(3, Math.max(0, Math.trunc(b))) as RiskClass;
  return clamped > a ? clamped : a;
}

function formatFieldNames(names: string[]): string {
  const quoted = names.slice(0, 3).map((n) => quoteName(n));
  return names.length > 3 ? `${quoted.join("、")}等 ${names.length} 个字段` : quoted.join("、");
}

/**
 * 纯函数：按四维信号计算最终风险等级与中文原因。
 */
export function computeRisk(signals: RiskSignals): RiskAssessment {
  if (signals.baseRisk === 0) {
    return { risk: 0, baseRisk: 0, elevated: false, reasons: [] };
  }

  let risk: RiskClass = signals.baseRisk;
  const reasons: string[] = [];
  const pushReason = (text: string) => {
    if (!reasons.includes(text)) reasons.push(text);
  };

  /* 1. 可逆性（reversibility）：不可逆写入一律抬至 L3 */
  if (signals.irreversibleReason) {
    risk = maxRisk(risk, 3);
    pushReason(signals.irreversibleReason);
  } else if (!signals.opReversible) {
    risk = maxRisk(risk, 3);
    pushReason("操作不可逆");
  }

  /* 2. 资源敏感度（sensitivity）：高引用、已验证知识、敏感字段 */
  const backlinks = signals.backlinkCount ?? 0;
  if (backlinks >= HIGH_BACKLINK_THRESHOLD) {
    risk = maxRisk(risk, 3);
    pushReason(`被 ${backlinks} 篇文档引用`);
  }

  if (signals.targetSensitivity === "restricted") {
    risk = maxRisk(risk, 3);
    pushReason("目标为严格受限内容");
  } else if (signals.targetSensitivity === "confidential") {
    risk = maxRisk(risk, 2);
    pushReason("目标包含保密内容");
  }

  if (signals.isVerified) {
    risk = maxRisk(risk, 3);
    pushReason("目标已标记为「已验证」");
  }

  if (signals.isPubliclyShared) {
    risk = maxRisk(risk, 3);
    pushReason("内容处于公开分享范围");
  }

  if (signals.unlockingLockedPage) {
    risk = maxRisk(risk, 3);
    pushReason("解锁已锁定页面");
  }

  const sensitiveFields = signals.touchedSensitiveFields ?? [];
  if (sensitiveFields.length > 0) {
    const label = formatFieldNames(sensitiveFields);
    if (signals.opName === "record.create") {
      risk = maxRisk(risk, 2);
      pushReason(`写入敏感字段${label}`);
    } else {
      risk = maxRisk(risk, 3);
      pushReason(`触及敏感字段${label}`);
    }
  }

  /* 3. 影响面（blastRadius）：超过阈值升一级 */
  const removed = signals.removedBlocks ?? 0;
  const changed = signals.changedBlocks ?? 0;
  const added = signals.addedBlocks ?? 0;
  const mutated = removed + changed;
  const totalBlocks = mutated + added;

  if (removed >= BLAST_REMOVED_BLOCKS_THRESHOLD) {
    risk = maxRisk(risk, signals.baseRisk + 1);
    pushReason(`单次删除 ${removed} 个块（大范围删改）`);
  } else if (mutated >= BLAST_MUTATED_BLOCKS_THRESHOLD) {
    risk = maxRisk(risk, signals.baseRisk + 1);
    pushReason(`单次改动 ${mutated} 个已有块（影响面大）`);
  } else if (totalBlocks >= BLAST_TOTAL_BLOCKS_THRESHOLD) {
    risk = maxRisk(risk, signals.baseRisk + 1);
    pushReason(`单次变更 ${totalBlocks} 个块（影响面大）`);
  }

  const descendants = signals.descendantCount ?? 0;
  if (signals.opName === "node.move" && descendants >= BLAST_SUBTREE_MOVE_THRESHOLD) {
    risk = maxRisk(risk, signals.baseRisk + 1);
    pushReason(`连带移动 ${descendants} 个子页面（影响面大）`);
  } else if (signals.opName === "node.delete" && descendants >= BLAST_SUBTREE_MOVE_THRESHOLD) {
    risk = maxRisk(risk, 3);
    pushReason(`连带删除 ${descendants} 个子页面`);
  }

  const mutatedFields = signals.mutatedSchemaFields ?? 0;
  const recCount = signals.collectionRecordCount ?? 0;
  if (signals.opName === "collection.updateSchema" && mutatedFields > 0) {
    if (recCount >= BLAST_SCHEMA_RECORDS_THRESHOLD) {
      risk = maxRisk(risk, 3);
      pushReason(`修改集合字段结构，波及 ${recCount} 条记录`);
    } else {
      risk = maxRisk(risk, signals.baseRisk + 1);
      pushReason(`修改或删除 ${mutatedFields} 个集合字段定义`);
    }
  }

  return {
    risk,
    baseRisk: signals.baseRisk,
    elevated: risk > signals.baseRisk,
    reasons,
  };
}

function hasCellValue(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isDateFieldValue(v)) return Boolean(extractDateStart(v));
  return true;
}

function changedSensitiveFields(fields: CollectionField[], before: Record<string, unknown>, values: Record<string, unknown>) {
  return fields.filter(({ id, sensitive }) => {
    if (!sensitive || !Object.hasOwn(values, id)) return false;
    const previous = hasCellValue(before[id]) ? before[id] : null;
    const next = hasCellValue(values[id]) ? values[id] : null;
    return JSON.stringify(previous) !== JSON.stringify(next);
  }).map(({ name }) => name);
}

async function countIncomingBacklinks(
  c: PoolClient,
  workspaceId: string,
  nodeId: string,
): Promise<number> {
  const res = await c.query<{ n: number }>(
    `select count(distinct nl.source_node_id)::int as n
       from node_links nl
       join nodes src on src.id = nl.source_node_id and src.deleted_at is null
      where nl.workspace_id = $1
        and nl.target_node_id = $2
        and nl.source_node_id <> $2`,
    [workspaceId, nodeId],
  );
  return res.rows[0]?.n ?? 0;
}

export function proposalWrite(input: Record<string, unknown>, target: Target, assessment: RiskAssessment) {
  const destination = assessment.proposalDestination;
  const payload = { ...input, ...destination };
  const nodeId = destination && "collectionId" in destination ? destination.collectionId
    : target.type === "node" ? target.id : typeof input.nodeId === "string" ? input.nodeId : null;
  return { payload, nodeId };
}

const NODE_MUTATION_OPS = new Set([
  "node.updateDocument",
  "node.updateTitle",
  "node.updateProps",
  "node.setBlocks",
  "node.patchBlocks",
  "node.restoreRevision",
  "node.move",
  "node.delete",
]);

/**
 * 在已开启的事务内采集目标资源与参数的真实信号，计算本次操作的有效风险等级。
 */
export async function assessOpRisk(
  c: PoolClient,
  op: AnyOp,
  rawInput: unknown,
  ctx: OpContext,
): Promise<RiskAssessment> {
  if (op.baseRisk === 0) {
    return { risk: 0, baseRisk: 0, elevated: false, reasons: [] };
  }
  // 快照只追加历史记录，以 L1 审计，既有页面内容及其版本保持原样。
  if (op.name === "node.createRevision" && op.baseRisk === 1) {
    return { risk: 1, baseRisk: 1, elevated: false, reasons: [] };
  }

  const input = (rawInput ?? {}) as Record<string, unknown>;
  const signals: RiskSignals = {
    opName: op.name,
    baseRisk: op.baseRisk,
    opReversible: op.reversible,
  };

  if (op.name === "journal.getOrCreate" && input.createIfMissing !== false) {
    const workspaceId = ctx.principal.workspace_id;
    const { space, parentId, sensitiveFields, ancestors } = await findJournalWriteDestination(c, ctx, rawInput as JournalRequest);
    signals.targetSensitivity = space.default_sensitivity;
    signals.touchedSensitiveFields = sensitiveFields;
    const rank = SensitivitySchema.options;
    for (const { sensitivity, review_state } of ancestors) {
      if (sensitivity && rank.indexOf(sensitivity) > rank.indexOf(signals.targetSensitivity)) {
        signals.targetSensitivity = sensitivity;
      }
      if (review_state === "verified") signals.isVerified = true;
    }
    signals.isPubliclyShared = await isNodeOrSpacePubliclyShared(c, workspaceId, parentId, space.id);
    const proposalDestination = parentId ? { spaceId: space.id, collectionId: parentId }
      : { spaceId: space.id, createCollection: true as const };
    return { ...computeRisk(signals), proposalDestination };
  }

  if (NODE_MUTATION_OPS.has(op.name) && typeof input.nodeId === "string") {
    const nodeId = input.nodeId;
    const nodeRes = await c.query<{
      space_id: string;
      type: string;
      parent_id: string | null;
      review_state: string;
      doc: unknown;
      props: Record<string, unknown> | null;
    }>(
      "select space_id, type, parent_id, review_state, doc, props from nodes where id = $1 and deleted_at is null",
      [nodeId],
    );
    const node = nodeRes.rows[0];
    if (node) {
      signals.isVerified = node.review_state === "verified";
      signals.backlinkCount = await countIncomingBacklinks(c, ctx.principal.workspace_id, nodeId);
      signals.isPubliclyShared = await isNodeOrSpacePubliclyShared(
        c,
        ctx.principal.workspace_id,
        nodeId,
        node.space_id,
      );

      if ((op.name === "node.updateTitle" || op.name === "node.updateDocument") &&
        typeof input.title === "string" && node.type === "record" && node.parent_id) {
        const primary = await loadRecordPrimaryTextField(c, node.parent_id);
        if (primary) signals.touchedSensitiveFields = changedSensitiveFields([primary], node.props ?? {}, { [primary.id]: input.title });
      }

      if (op.name === "node.move" || op.name === "node.delete") {
        signals.descendantCount = await descendantCount(c, nodeId);
      }

      if ((op.name === "node.updateProps" || op.name === "node.updateDocument") && input.props && typeof input.props === "object") {
        const curStyle = (node.props?.pageStyle ?? null) as Record<string, unknown> | null;
        const wasLocked = Boolean(curStyle && curStyle.locked === true);
        const patchProps = input.props as Record<string, unknown>;
        if (wasLocked && "pageStyle" in patchProps) {
          const nextStyle = patchProps.pageStyle as Record<string, unknown> | null;
          if (nextStyle === null || (typeof nextStyle === "object" && nextStyle.locked !== true)) {
            signals.unlockingLockedPage = true;
          }
        }
      }

      if ((op.name === "node.setBlocks" || op.name === "node.updateDocument") && Array.isArray(input.blocks)) {
        const before: BlockTree = isBlockTree(node.doc) ? node.doc : EMPTY_TREE;
        const inputBlocks = input.blocks as InputBlock[];
        const after = preserveUnchangedBlockMetadata(
          before,
          inputBlocks,
          normalizeTree(inputBlocks, ctx.principal.id),
          { preserveProvenance: !ctx.fromCollab },
        );
        const diff = diffTrees(before, after);
        signals.removedBlocks = diff.removed.length;
        signals.changedBlocks = diff.changed.length;
        signals.addedBlocks = diff.added.length;
      } else if ((op.name === "node.patchBlocks" || op.name === "node.updateDocument") && Array.isArray(input.patches)) {
        const before: BlockTree = isBlockTree(node.doc) ? node.doc : EMPTY_TREE;
        const patches = input.patches as BlockPatch[];
        try {
          const after = patchTree(before, patches, ctx.principal.id);
          const diff = diffTrees(before, after);
          signals.removedBlocks = diff.removed.length;
          signals.changedBlocks = diff.changed.length;
          signals.addedBlocks = diff.added.length;
        } catch {
          // 补丁引用了不存在的块时退回按补丁动作粗略计数，交由后续 execute 报精确业务错误
          signals.removedBlocks = patches.filter((p) => p.op === "delete").length;
          signals.changedBlocks = patches.filter((p) => p.op === "update" || p.op === "move").length;
          signals.addedBlocks = patches.filter((p) => p.op === "insert").length;
        }
      } else if (op.name === "node.restoreRevision" && typeof input.revisionId === "string") {
        const revRes = await c.query<{ doc: unknown }>(
          "select doc from node_revisions where id = $1 and workspace_id = $2 and node_id = $3",
          [input.revisionId, ctx.principal.workspace_id, nodeId],
        );
        const revDoc = revRes.rows[0]?.doc;
        if (revDoc !== undefined) {
          const before: BlockTree = isBlockTree(node.doc) ? node.doc : EMPTY_TREE;
          const after: BlockTree = isBlockTree(revDoc) ? revDoc : EMPTY_TREE;
          const diff = diffTrees(before, after);
          signals.removedBlocks = diff.removed.length;
          signals.changedBlocks = diff.changed.length;
          signals.addedBlocks = diff.added.length;
        }
      }
    }
    return computeRisk(signals);
  }

  if (op.name === "record.create" && typeof input.collectionId === "string") {
    const colRes = await c.query<{
      space_id: string;
      review_state: string;
      props: Record<string, unknown>;
    }>(
      "select space_id, review_state, props from nodes where id = $1 and deleted_at is null",
      [input.collectionId],
    );
    const col = colRes.rows[0];
    if (col) {
      signals.isVerified = col.review_state === "verified";
      signals.isPubliclyShared = await isNodeOrSpacePubliclyShared(
        c,
        ctx.principal.workspace_id,
        input.collectionId,
        col.space_id,
      );
    }
    const fields = CollectionSchemaSchema.safeParse(col?.props?.schema).data?.fields ?? [];
    const values = (input.values ?? {}) as Record<string, unknown>;
    signals.touchedSensitiveFields = fields
      .filter((f) => f.sensitive && hasCellValue(values[f.id]))
      .map((f) => f.name);
    return computeRisk(signals);
  }

  if (op.name === "record.update" && typeof input.recordId === "string") {
    const recRes = await c.query<{
      space_id: string;
      parent_id: string | null;
      review_state: string;
      props: Record<string, unknown>;
    }>("select space_id, parent_id, review_state, props from nodes where id = $1 and deleted_at is null", [
      input.recordId,
    ]);
    const rec = recRes.rows[0];
    if (rec) {
      signals.isPubliclyShared = await isNodeOrSpacePubliclyShared(
        c,
        ctx.principal.workspace_id,
        input.recordId,
        rec.space_id,
      );
    }
    if (rec && rec.parent_id) {
      const colRes = await c.query<{ review_state: string; props: Record<string, unknown> }>(
        "select review_state, props from nodes where id = $1 and deleted_at is null",
        [rec.parent_id],
      );
      const col = colRes.rows[0];
      signals.isVerified = rec.review_state === "verified" || col?.review_state === "verified";
      const fields = CollectionSchemaSchema.safeParse(col?.props?.schema).data?.fields ?? [];
      const values = (input.values ?? {}) as Record<string, unknown>;
      signals.touchedSensitiveFields = changedSensitiveFields(fields, rec.props, values);
    }
    return computeRisk(signals);
  }

  if (
    op.name === "collection.updateSchema" &&
    typeof input.collectionId === "string" &&
    Array.isArray(input.fields)
  ) {
    const colRes = await c.query<{
      space_id: string;
      review_state: string;
      props: Record<string, unknown>;
    }>(
      "select space_id, review_state, props from nodes where id = $1 and deleted_at is null",
      [input.collectionId],
    );
    const col = colRes.rows[0];
    if (col) {
      signals.isVerified = col.review_state === "verified";
      signals.isPubliclyShared = await isNodeOrSpacePubliclyShared(
        c,
        ctx.principal.workspace_id,
        input.collectionId,
        col.space_id,
      );
      const before = CollectionSchemaSchema.safeParse(col.props.schema).data?.fields ?? [];
      const parsedAfter = CollectionSchemaSchema.safeParse({ fields: input.fields });
      const after = parsedAfter.success ? parsedAfter.data.fields : [];

      const oldById = new Map(before.map((f) => [f.id, f]));
      const afterById = new Map(after.map((f) => [f.id, f]));

      const removed = before.filter((f) => !afterById.has(f.id));
      const shapeChanged = after.filter((f) => {
        const old = oldById.get(f.id);
        return (
          old !== undefined &&
          (!sameFieldValueShape(old, f) ||
            (old.formula ?? "") !== (f.formula ?? "") ||
            (old.relationTarget ?? "") !== (f.relationTarget ?? ""))
        );
      });
      signals.mutatedSchemaFields = removed.length + shapeChanged.length;

      const sensitiveTouched: string[] = [];
      for (const rf of removed) {
        if (rf.sensitive) sensitiveTouched.push(rf.name);
      }
      for (const af of after) {
        const old = oldById.get(af.id);
        if (!old) continue;
        const wasOrIsSensitive = Boolean(old.sensitive) || Boolean(af.sensitive);
        const altered =
          !sameFieldValueShape(old, af) || Boolean(old.sensitive) !== Boolean(af.sensitive);
        if (wasOrIsSensitive && altered) {
          sensitiveTouched.push(af.name || old.name);
        }
      }
      signals.touchedSensitiveFields = sensitiveTouched;

      const recRes = await c.query<{ props: Record<string, unknown> }>(
        "select props from nodes where parent_id = $1 and type = 'record' and deleted_at is null",
        [input.collectionId],
      );
      signals.collectionRecordCount = recRes.rows.length;

      const valueConvertChanged = after.filter((f) => {
        const old = oldById.get(f.id);
        return old !== undefined && !sameFieldValueShape(old, f);
      });
      if ((removed.length > 0 || valueConvertChanged.length > 0) && recRes.rows.length > 0) {
        let dataLossCount = 0;
        for (const rec of recRes.rows) {
          let lost = false;
          for (const rf of removed) {
            if (hasCellValue(rec.props[rf.id])) {
              lost = true;
              break;
            }
          }
          if (!lost) {
            for (const cf of valueConvertChanged) {
              if (!hasCellValue(rec.props[cf.id])) continue;
              if (convertFieldValue(oldById.get(cf.id)!, cf, rec.props[cf.id]) === undefined) {
                lost = true;
                break;
              }
            }
          }
          if (lost) dataLossCount++;
        }
        if (dataLossCount > 0) {
          signals.irreversibleReason =
            removed.length > 0
              ? `删除字段${formatFieldNames(removed.map((f) => f.name))}将永久清除 ${dataLossCount} 条记录中的数据（不可逆）`
              : `修改字段类型将永久清除 ${dataLossCount} 条记录中无法转换的数据（不可逆）`;
        }
      }
    }
    return computeRisk(signals);
  }

  if (op.name === "file.delete" && typeof input.fileId === "string" && input.fileId.length > 0) {
    const edgeRefRes = await c.query<{ n: number }>(
      `select count(distinct src_node)::int as n
         from edges
        where workspace_id = $1
          and dst_text is not null
          and position($2 in dst_text) > 0`,
      [ctx.principal.workspace_id, input.fileId],
    );
    let refs = edgeRefRes.rows[0]?.n ?? 0;
    if (refs === 0) {
      const refRes = await c.query<{ n: number }>(
        `select count(*)::int as n
           from nodes
          where workspace_id = $1
            and deleted_at is null
            and (position($2 in coalesce(doc::text, '')) > 0 or position($2 in coalesce(props::text, '')) > 0)`,
        [ctx.principal.workspace_id, input.fileId],
      );
      refs = refRes.rows[0]?.n ?? 0;
    }
    if (refs > 0) {
      signals.irreversibleReason = `文件正被 ${refs} 个页面或记录引用，删除后无法通过会话撤销恢复（不可逆）`;
    }
    return computeRisk(signals);
  }

  return computeRisk(signals);
}
