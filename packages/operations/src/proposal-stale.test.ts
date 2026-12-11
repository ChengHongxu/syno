import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree, patchTree } from "@syno/blocks";
import type { ProposalBaseSnapshot } from "@syno/db";
import {
  computeBlockHashes,
  detectPatchBlocksConflicts,
  mergeSetBlocksThreeWay,
} from "./proposal-stale.js";

function snapshotOf(nodeId: string, tree: ReturnType<typeof normalizeTree>): ProposalBaseSnapshot & { tree: ReturnType<typeof normalizeTree> } {
  return {
    nodeId,
    updatedAt: "2026-12-09T00:00:00.000Z",
    root: [...tree.root],
    blockHashes: computeBlockHashes(tree),
    tree,
  };
}

test("detectPatchBlocksConflicts：人类修改未触碰块不冲突，修改同块或锚点块准确报冲突", () => {
  const base = normalizeTree(
    [
      { id: "B1", type: "paragraph", text: "第一段" },
      { id: "B2", type: "paragraph", text: "第二段" },
      { id: "B3", type: "paragraph", text: "第三段" },
    ],
    "human:1",
  );
  const snap = snapshotOf("doc1", base);

  // 人类仅改了 B1，提案仅改 B2 → 无冲突
  const liveOtherChanged = patchTree(base, [{ op: "update", blockId: "B1", text: "人类改了第一段" }], "human:1");
  assert.deepEqual(
    detectPatchBlocksConflicts(snap, liveOtherChanged, [{ op: "update", blockId: "B2", text: "Agent 改第二段" }]),
    [],
  );

  // 人类改了 B2，提案也改 B2 → 报 B2 冲突
  const liveSameChanged = patchTree(base, [{ op: "update", blockId: "B2", text: "人类改了第二段" }], "human:1");
  assert.deepEqual(
    detectPatchBlocksConflicts(snap, liveSameChanged, [{ op: "update", blockId: "B2", text: "Agent 改第二段" }]),
    ["B2"],
  );

  // 提案在 B1 后插入，人类并发改了锚点 B1 → 报 B1 冲突
  assert.deepEqual(
    detectPatchBlocksConflicts(snap, liveOtherChanged, [
      { op: "insert", parentId: null, afterId: "B1", block: { id: "NEW1", type: "paragraph", text: "紧跟第一段" } },
    ]),
    ["B1"],
  );

  // 提案删除含子块的容器，人类并发修改了容器内子块 → 报子块冲突
  const nestedBase = normalizeTree(
    [{ id: "Q1", type: "blockquote", children: [{ id: "Q1_P", type: "paragraph", text: "引用原句" }] }],
    "human:1",
  );
  const nestedSnap = snapshotOf("doc2", nestedBase);
  const nestedLive = patchTree(nestedBase, [{ op: "update", blockId: "Q1_P", text: "人类修订后的引用" }], "human:1");
  assert.deepEqual(detectPatchBlocksConflicts(nestedSnap, nestedLive, [{ op: "delete", blockId: "Q1" }]), ["Q1_P"]);
});

test("mergeSetBlocksThreeWay：无冲突并发修改自动 3-way merge，同块修改与改删冲突精准拦截", () => {
  const base = normalizeTree(
    [
      { id: "B1", type: "paragraph", text: "段落一原文" },
      { id: "B2", type: "paragraph", text: "段落二原文" },
      { id: "B3", type: "paragraph", text: "段落三原文" },
    ],
    "human:1",
  );
  const snap = snapshotOf("doc1", base);

  // 人类并发修改 B1 并在末尾新增 H_NEW；Agent 提案修改 B2 并删除 B3 且新增 A_NEW
  const live = normalizeTree(
    [
      { id: "B1", type: "paragraph", text: "人类并发更新的段落一", author: "human:1", lastEdit: "human:1" },
      { id: "B2", type: "paragraph", text: "段落二原文", author: "human:1", lastEdit: "human:1" },
      { id: "B3", type: "paragraph", text: "段落三原文", author: "human:1", lastEdit: "human:1" },
      { id: "H_NEW", type: "paragraph", text: "人类新加的段落", author: "human:1", lastEdit: "human:1" },
    ],
    "human:1",
  );
  const proposedInput = [
    { id: "B1", type: "paragraph", text: "段落一原文" },
    { id: "B2", type: "paragraph", text: "Agent 润色后的段落二" },
    { id: "A_NEW", type: "paragraph", text: "Agent 补充的段落" },
  ];

  const merged = mergeSetBlocksThreeWay(snap, live, proposedInput, "agent:1");
  assert.equal(merged.drifted, true);
  assert.deepEqual(merged.conflicts, []);
  const byId = new Map(merged.mergedBlocks.map((b) => [b.id, b]));
  assert.equal(byId.get("B1")?.content?.[0]?.text, "人类并发更新的段落一");
  assert.equal(byId.get("B1")?.lastEdit, "human:1");
  assert.equal(byId.get("B2")?.content?.[0]?.text, "Agent 润色后的段落二");
  assert.equal(byId.get("B2")?.author, "human:1");
  assert.equal(byId.get("B2")?.lastEdit, "agent:1");
  assert.equal(byId.has("B3"), false, "未被人类改动的 B3 应按提案删除");
  assert.equal(byId.get("H_NEW")?.content?.[0]?.text, "人类新加的段落");
  assert.equal(byId.get("A_NEW")?.content?.[0]?.text, "Agent 补充的段落");

  // 同块冲突：人类和 Agent 同时把 B2 改成不同内容
  const liveConflict = patchTree(base, [{ op: "update", blockId: "B2", text: "人类改的段落二" }], "human:1");
  const resConflict = mergeSetBlocksThreeWay(snap, liveConflict, proposedInput, "agent:1");
  assert.equal(resConflict.drifted, true);
  assert.deepEqual(resConflict.conflicts, ["B2"]);

  // 改删冲突：人类改了 B3，Agent 提案删了 B3
  const liveDelConflict = patchTree(base, [{ op: "update", blockId: "B3", text: "人类刚补充了 B3" }], "human:1");
  const resDelConflict = mergeSetBlocksThreeWay(snap, liveDelConflict, proposedInput, "agent:1");
  assert.deepEqual(resDelConflict.conflicts, ["B3"]);
});

test("setBlocks 3-way merge preserves a human review made after submission", () => {
  const base = normalizeTree([
    { id: "reviewed", type: "paragraph", text: "Agent paragraph", provenance: { source: "agent:writer" } },
    { id: "edited", type: "paragraph", text: "Other paragraph" },
  ], "agent:writer");
  const live = structuredClone(base);
  live.blocks.reviewed!.lastEdit = "human:reviewer";
  live.blocks.reviewed!.provenance = { source: "human", rationale: "Reviewed" };
  const result = mergeSetBlocksThreeWay(snapshotOf("doc", base), live, [
    { id: "reviewed", type: "paragraph", text: "Agent paragraph" },
    { id: "edited", type: "paragraph", text: "Proposal edit" },
  ], "agent:writer");
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.mergedBlocks[0]?.lastEdit, "human:reviewer");
  assert.deepEqual(result.mergedBlocks[0]?.provenance, live.blocks.reviewed!.provenance);
});

test("setBlocks conflicts when a proposed deletion targets a block moved beneath another parent", () => {
  const parent = { id: "parent", type: "blockquote", children: [{ id: "child", type: "paragraph", text: "kept" }] };
  const moved = { id: "moved", type: "paragraph", text: "manually moved" };
  const baseline = normalizeTree([parent, moved], "human");
  const live = normalizeTree([{ ...parent, children: [...parent.children, moved] }], "human");
  const result = mergeSetBlocksThreeWay(snapshotOf("doc", baseline), live, [parent], "human");
  assert.deepEqual(result.conflicts, ["moved"]);
});
