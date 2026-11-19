/**
 * 风险分级引擎纯函数单元测试（op × 敏感度 × 影响面 × 可逆性）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  BLAST_MUTATED_BLOCKS_THRESHOLD,
  BLAST_REMOVED_BLOCKS_THRESHOLD,
  BLAST_SCHEMA_RECORDS_THRESHOLD,
  BLAST_SUBTREE_MOVE_THRESHOLD,
  BLAST_TOTAL_BLOCKS_THRESHOLD,
  computeRisk,
  HIGH_BACKLINK_THRESHOLD,
} from "./risk.js";

test("只读操作（baseRisk = 0）永远保持 L0，不受任何信号抬升", () => {
  const res = computeRisk({
    opName: "node.get",
    baseRisk: 0,
    opReversible: false,
    backlinkCount: 99,
    isVerified: true,
  });
  assert.deepEqual(res, { risk: 0, baseRisk: 0, elevated: false, reasons: [] });
});

test("常规低风险可逆操作保持原 baseRisk，无抬升原因", () => {
  const titleRes = computeRisk({
    opName: "node.updateTitle",
    baseRisk: 1,
    opReversible: true,
    backlinkCount: HIGH_BACKLINK_THRESHOLD - 1,
    isVerified: false,
  });
  assert.deepEqual(titleRes, { risk: 1, baseRisk: 1, elevated: false, reasons: [] });

  const patchRes = computeRisk({
    opName: "node.patchBlocks",
    baseRisk: 2,
    opReversible: true,
    removedBlocks: 1,
    changedBlocks: 2,
    addedBlocks: 3,
  });
  assert.deepEqual(patchRes, { risk: 2, baseRisk: 2, elevated: false, reasons: [] });
});

test("敏感度：高引用文档将 L1（改标题）和 L2（改正文/移动）一律抬升为 L3", () => {
  const l1 = computeRisk({
    opName: "node.updateTitle",
    baseRisk: 1,
    opReversible: true,
    backlinkCount: HIGH_BACKLINK_THRESHOLD,
  });
  assert.equal(l1.risk, 3);
  assert.equal(l1.elevated, true);
  assert.deepEqual(l1.reasons, [`被 ${HIGH_BACKLINK_THRESHOLD} 篇文档引用`]);

  const l2 = computeRisk({
    opName: "node.patchBlocks",
    baseRisk: 2,
    opReversible: true,
    backlinkCount: 5,
  });
  assert.equal(l2.risk, 3);
  assert.equal(l2.elevated, true);
  assert.deepEqual(l2.reasons, ["被 5 篇文档引用"]);
});

test("敏感度：已验证（verified）节点将 L1/L2 修改抬升为 L3", () => {
  const res = computeRisk({
    opName: "node.setBlocks",
    baseRisk: 2,
    opReversible: true,
    isVerified: true,
  });
  assert.equal(res.risk, 3);
  assert.equal(res.elevated, true);
  assert.deepEqual(res.reasons, ["目标已标记为「已验证」"]);
});

test("敏感度：集合敏感字段 —— 新建记录升 L2，修改记录/改字段结构升 L3", () => {
  const createRec = computeRisk({
    opName: "record.create",
    baseRisk: 1,
    opReversible: true,
    touchedSensitiveFields: ["薪资"],
  });
  assert.equal(createRec.risk, 2);
  assert.equal(createRec.elevated, true);
  assert.deepEqual(createRec.reasons, ["写入敏感字段「薪资」"]);

  const updateRec = computeRisk({
    opName: "record.update",
    baseRisk: 1,
    opReversible: true,
    touchedSensitiveFields: ["薪资", "合同金额"],
  });
  assert.equal(updateRec.risk, 3);
  assert.equal(updateRec.elevated, true);
  assert.deepEqual(updateRec.reasons, ["触及敏感字段「薪资」、「合同金额」"]);
});

test("影响面：块级大范围删除/修改/重写将 L2 抬升为 L3", () => {
  const manyRemoved = computeRisk({
    opName: "node.patchBlocks",
    baseRisk: 2,
    opReversible: true,
    removedBlocks: BLAST_REMOVED_BLOCKS_THRESHOLD,
  });
  assert.equal(manyRemoved.risk, 3);
  assert.deepEqual(manyRemoved.reasons, [`单次删除 ${BLAST_REMOVED_BLOCKS_THRESHOLD} 个块（大范围删改）`]);

  const manyMutated = computeRisk({
    opName: "node.setBlocks",
    baseRisk: 2,
    opReversible: true,
    removedBlocks: 2,
    changedBlocks: BLAST_MUTATED_BLOCKS_THRESHOLD - 2,
  });
  assert.equal(manyMutated.risk, 3);
  assert.deepEqual(manyMutated.reasons, [`单次改动 ${BLAST_MUTATED_BLOCKS_THRESHOLD} 个已有块（影响面大）`]);

  const hugeAdd = computeRisk({
    opName: "node.setBlocks",
    baseRisk: 2,
    opReversible: true,
    addedBlocks: BLAST_TOTAL_BLOCKS_THRESHOLD,
  });
  assert.equal(hugeAdd.risk, 3);
  assert.deepEqual(hugeAdd.reasons, [`单次变更 ${BLAST_TOTAL_BLOCKS_THRESHOLD} 个块（影响面大）`]);
});

test("影响面：移动子树与修改集合字段结构按阈值升一级", () => {
  const moveSubtree = computeRisk({
    opName: "node.move",
    baseRisk: 2,
    opReversible: true,
    descendantCount: BLAST_SUBTREE_MOVE_THRESHOLD,
  });
  assert.equal(moveSubtree.risk, 3);
  assert.deepEqual(moveSubtree.reasons, [`连带移动 ${BLAST_SUBTREE_MOVE_THRESHOLD} 个子页面（影响面大）`]);

  const schemaSmall = computeRisk({
    opName: "collection.updateSchema",
    baseRisk: 1,
    opReversible: true,
    mutatedSchemaFields: 1,
    collectionRecordCount: 2,
  });
  assert.equal(schemaSmall.risk, 2);
  assert.deepEqual(schemaSmall.reasons, ["修改或删除 1 个集合字段定义"]);

  const schemaLarge = computeRisk({
    opName: "collection.updateSchema",
    baseRisk: 1,
    opReversible: true,
    mutatedSchemaFields: 2,
    collectionRecordCount: BLAST_SCHEMA_RECORDS_THRESHOLD,
  });
  assert.equal(schemaLarge.risk, 3);
  assert.deepEqual(schemaLarge.reasons, [
    `修改集合字段结构，波及 ${BLAST_SCHEMA_RECORDS_THRESHOLD} 条记录`,
  ]);
});

test("可逆性：静态不可逆或动态清除已有数据一律抬升为 L3", () => {
  const staticIrrev = computeRisk({
    opName: "custom.wipe",
    baseRisk: 1,
    opReversible: false,
  });
  assert.equal(staticIrrev.risk, 3);
  assert.deepEqual(staticIrrev.reasons, ["操作不可逆"]);

  const dynamicIrrev = computeRisk({
    opName: "collection.updateSchema",
    baseRisk: 1,
    opReversible: true,
    mutatedSchemaFields: 1,
    collectionRecordCount: 3,
    irreversibleReason: "删除字段「预算」将永久清除 3 条记录中的数据（不可逆）",
  });
  assert.equal(dynamicIrrev.risk, 3);
  assert.equal(dynamicIrrev.elevated, true);
  assert.equal(dynamicIrrev.reasons[0], "删除字段「预算」将永久清除 3 条记录中的数据（不可逆）");
});

test("多维叠加：同一操作同时命中敏感度与影响面时保留全部原因", () => {
  const res = computeRisk({
    opName: "node.delete",
    baseRisk: 3,
    opReversible: true,
    backlinkCount: 4,
    isVerified: true,
    descendantCount: 5,
  });
  assert.equal(res.risk, 3);
  assert.equal(res.elevated, false);
  assert.deepEqual(res.reasons, [
    "被 4 篇文档引用",
    "目标已标记为「已验证」",
    "连带删除 5 个子页面",
  ]);
});
