import test from "node:test";
import assert from "node:assert/strict";
import { diffTrees, normalizeTree, treeToInput } from "./index.js";

test("treeToInput ∘ normalizeTree 保持 id/顺序/作者/props", () => {
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 1 }, text: "标题" },
      { type: "paragraph", text: "正文", author: "agent:pi" },
      { type: "blockquote", children: [{ type: "paragraph", text: "引用" }] },
    ],
    "human:cheng",
  );
  const again = normalizeTree(treeToInput(tree), "someone-else");
  assert.deepEqual(again, tree, "逐块 author 不能被调用者覆盖");
});

test("缺省 author 时沿用调用者", () => {
  const tree = normalizeTree([{ type: "paragraph", text: "x" }], "human:cheng");
  assert.equal(tree.blocks[tree.root[0]!]!.author, "human:cheng");
});

test("diffTrees 忽略键序差异（jsonb 读回后的常见情形）", () => {
  const a = normalizeTree([{ type: "paragraph", text: "同一段" }], "h");
  const b: typeof a = {
    version: 1,
    root: [...a.root],
    blocks: Object.fromEntries(
      Object.entries(a.blocks).map(([id, blk]) => [
        id,
        { ...blk, content: blk.content.map((n) => ({ text: n.text ?? "", type: n.type, marks: n.marks })) },
      ]),
    ),
  };
  assert.equal(JSON.stringify(a) === JSON.stringify(b), false, "前提：键序确实不同");
  const d = diffTrees(a, b);
  assert.deepEqual([d.added, d.removed, d.changed], [[], [], []]);
});
