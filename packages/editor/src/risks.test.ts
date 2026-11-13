/**
 * 风险燃尽测试：IME 防护、块拖拽事务、同块并发
 *
 * 三个 M1 早期风险点，每个用纯逻辑测试覆盖，不依赖浏览器环境：
 *   1. IME 组合期 inputRules 误触发 → shouldBlockDuringComposition 状态机
 *   2. 块拖拽 blockId 存活 → moveBlock 事务前后 ID 集合不变
 *   3. 同块并发编辑 → 收敛、ID 唯一、docToTree 不抛
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { EditorState } from "@tiptap/pm/state";
import { normalizeTree } from "@syno/blocks";
import { getSchema } from "./schema.js";
import { treeToDoc, docToTree } from "./codec.js";
import { treeToYDoc, yDocToTree } from "./ydoc.js";
import { shouldBlockDuringComposition } from "./ime-guard.js";
import { moveBlock, moveBlockBy, rootBlockIds } from "./block-move.js";

const schema = getSchema();

/** 用块树构造一个可派发事务的 EditorState */
function stateFromTexts(texts: string[]): { state: EditorState; ids: string[] } {
  const tree = normalizeTree(
    texts.map((t) => ({ type: "paragraph" as const, text: t })),
    "human:test",
  );
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  return { state: EditorState.create({ doc }), ids: tree.root };
}

// ─────────────────────────────────────────────────────────────
// 风险 1：IME 防护
// shouldBlockDuringComposition 是纯函数，不依赖 DOM 或 EditorView。
// ─────────────────────────────────────────────────────────────

/** 构造一个有 docChanged 和 steps 的伪事务，steps 的 toJSON 返回指定结构 */
function fakeTr(stepType: string, topType?: string): unknown {
  return {
    docChanged: true,
    steps: [
      {
        toJSON: () =>
          topType
            ? { stepType, slice: { content: [{ type: topType }] } }
            : { stepType },
      },
    ],
  };
}

test("IME: 纯文字插入（slice 顶层 text）在组合期不拦截", () => {
  assert.equal(shouldBlockDuringComposition(fakeTr("replace", "text") as never), false);
});

test("IME: inputRule 把段落改成 heading（slice 顶层 heading）在组合期拦截", () => {
  assert.equal(shouldBlockDuringComposition(fakeTr("replace", "heading") as never), true);
});

test("IME: replaceAround（list 包裹）在组合期拦截", () => {
  assert.equal(shouldBlockDuringComposition(fakeTr("replaceAround") as never), true);
});

test("IME: 无文档变化的事务不拦截", () => {
  assert.equal(shouldBlockDuringComposition({ docChanged: false, steps: [] } as never), false);
});

// ─────────────────────────────────────────────────────────────
// 风险 2：块拖拽事务 —— blockId 在 move 里存活
// ─────────────────────────────────────────────────────────────

test("块拖拽：把第一块移到最后，blockId 保持、文字顺序正确", () => {
  const { state, ids } = stateFromTexts(["A", "B", "C"]);
  const [idA, idB, idC] = ids as [string, string, string];
  assert.ok(idA && idB && idC);

  const result = moveBlock(state, idA, { afterId: idC });
  assert.ok(result, "moveBlock 应成功");

  const newTree = docToTree(result.tr.doc);
  assert.deepEqual(newTree.root, [idB, idC, idA], "顺序变为 B-C-A");
  assert.deepEqual(new Set(newTree.root), new Set(ids), "blockId 集合不变");
  // 文字内容跟着块走
  assert.equal(newTree.blocks[idA]!.content[0]!.text, "A");
  assert.equal(newTree.blocks[idB]!.content[0]!.text, "B");
  assert.equal(newTree.blocks[idC]!.content[0]!.text, "C");
});

test("块拖拽：移到最前（afterId=null），blockId 保持", () => {
  const { state, ids } = stateFromTexts(["A", "B", "C"]);
  const [idA, idB, idC] = ids as [string, string, string];

  const result = moveBlock(state, idC, { afterId: null });
  assert.ok(result);

  const newTree = docToTree(result.tr.doc);
  assert.deepEqual(newTree.root, [idC, idA, idB], "顺序变为 C-A-B");
  assert.deepEqual(new Set(newTree.root), new Set(ids));
});

test("块拖拽：相邻移动（B 移到 A 前）结果正确", () => {
  const { state, ids } = stateFromTexts(["A", "B", "C"]);
  const [idA, idB, idC] = ids as [string, string, string];

  const result = moveBlock(state, idB, { afterId: null });
  assert.ok(result);
  const newTree = docToTree(result.tr.doc);
  assert.deepEqual(newTree.root, [idB, idA, idC], "顺序变为 B-A-C");
});

test("块拖拽：source 或 target 不存在返回 null", () => {
  const { state, ids } = stateFromTexts(["A"]);
  assert.equal(moveBlock(state, "NONEXISTENT", { afterId: null }), null);
  assert.equal(moveBlock(state, ids[0] as string, { afterId: "NONEXISTENT" }), null);
});

// ─────────────────────────────────────────────────────────────
// 风险 3：同块并发编辑
// 两端同时改同一个段落的文字，验证收敛、ID 唯一、投影不抛。
// ─────────────────────────────────────────────────────────────

test("同块并发：两端改同一段不同位置 → 收敛、ID 唯一、docToTree 不抛", () => {
  const base = treeToYDoc(
    normalizeTree([{ type: "paragraph" as const, text: "基线文字" }], "human:test"),
    schema,
  );
  const alice = new Y.Doc();
  const bob = new Y.Doc();
  Y.applyUpdate(alice, Y.encodeStateAsUpdate(base));
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(base));

  // 甲在开头插入，乙在末尾插入 —— 同一块不同位置
  const edit = (doc: Y.Doc, insertAt: number, text: string) => {
    doc.transact(() => {
      const para = doc.getXmlFragment("content").get(0) as Y.XmlElement;
      const t = new Y.XmlText();
      t.insert(0, text);
      para.insert(insertAt, [t]);
    });
  };
  edit(alice, 0, "甲前");
  edit(bob, 1, "乙后");

  // 双向同步
  Y.applyUpdate(alice, Y.encodeStateAsUpdate(bob));
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(alice));

  // 收敛到同一结果
  const ta = yDocToTree(alice, schema);
  const tb = yDocToTree(bob, schema);
  assert.deepEqual(ta.root, tb.root, "两端 root 一致");
  assert.equal(ta.root.length, 1, "仍然只有一块");
  // blockId 唯一（只有一个）
  assert.equal(ta.root.length, new Set(ta.root).size, "ID 唯一");
  // 投影不抛 + 文字都还在
  const text = ta.blocks[ta.root[0]!]!.content.map((n) => n.text ?? "").join("");
  assert.ok(text.includes("甲前"), "甲的编辑保留");
  assert.ok(text.includes("乙后"), "乙的编辑保留");
  assert.ok(text.includes("基线"), "基线文字保留");
});

// ─────────────────────────────────────────────────────────────
// 风险 2b：快捷键移动（⌥↑/⌥↓）—— moveBlockBy 与根层块序
// ─────────────────────────────────────────────────────────────

test("快捷键移动：rootBlockIds 按文档顺序返回根层块 ID", () => {
  const { state, ids } = stateFromTexts(["A", "B", "C"]);
  assert.deepEqual(rootBlockIds(state.doc), ids);
});

test("快捷键移动：中间块上移一格", () => {
  const { state, ids } = stateFromTexts(["A", "B", "C"]);
  const [idA, idB, idC] = ids as [string, string, string];

  const result = moveBlockBy(state, idB!, -1);
  assert.ok(result);
  const newTree = docToTree(result.tr.doc);
  assert.deepEqual(newTree.root, [idB, idA, idC], "B 与 A 交换");
  assert.deepEqual(new Set(newTree.root), new Set(ids), "blockId 集合不变");
});

test("快捷键移动：中间块下移一格", () => {
  const { state, ids } = stateFromTexts(["A", "B", "C"]);
  const [idA, idB, idC] = ids as [string, string, string];

  const result = moveBlockBy(state, idB!, 1);
  assert.ok(result);
  const newTree = docToTree(result.tr.doc);
  assert.deepEqual(newTree.root, [idA, idC, idB], "B 与 C 交换");
});

test("快捷键移动：首块上移 / 尾块下移返回 null（不产生空事务）", () => {
  const { state, ids } = stateFromTexts(["A", "B", "C"]);
  assert.equal(moveBlockBy(state, ids[0] as string, -1), null);
  assert.equal(moveBlockBy(state, ids[2] as string, 1), null);
});

test("快捷键移动：未知块 ID 返回 null", () => {
  const { state } = stateFromTexts(["A"]);
  assert.equal(moveBlockBy(state, "NONEXISTENT", 1), null);
});
