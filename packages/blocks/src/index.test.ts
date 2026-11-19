import test from "node:test";
import assert from "node:assert/strict";
import {
  diffTrees,
  extractNodeRefs,
  extractPrincipalMentions,
  nodeRefTarget,
  normalizeTree,
  principalRefTarget,
  treeToInput,
} from "./index.js";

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

test("nodeRefTarget 只认 /p/ 前缀", () => {
  assert.equal(nodeRefTarget("/p/ABC"), "ABC");
  assert.equal(nodeRefTarget("/p/ABC#block"), "ABC");
  assert.equal(nodeRefTarget("https://x.com/p/ABC"), null);
  assert.equal(nodeRefTarget("/pages/ABC"), null);
  assert.equal(nodeRefTarget("/p/"), null);
});

test("extractNodeRefs：按块记、同块多目标、忽略外链", () => {
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "见 " },
          { type: "text", text: "页面一", marks: [{ type: "link", attrs: { href: "/p/N1" } }] },
          { type: "text", text: " 与 " },
          { type: "text", text: "页面二", marks: [{ type: "link", attrs: { href: "/p/N2" } }] },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "外链", marks: [{ type: "link", attrs: { href: "https://example.com/p/N1" } }] },
        ],
      },
    ],
    "human:test",
  );
  const refs = extractNodeRefs(tree);
  assert.equal(refs.length, 2);
  assert.deepEqual(refs.map((r) => r.targetNodeId).sort(), ["N1", "N2"]);
  assert.deepEqual(refs.map((r) => r.text).sort(), ["页面一", "页面二"]);
  // 每个引用都带上了自己所在的块
  for (const r of refs) assert.ok(tree.blocks[r.blockId]);
});

test("extractNodeRefs：同一目标在同一块内只记一次", () => {
  const tree = normalizeTree(
    [{
      type: "paragraph",
      content: [
        { type: "text", text: "A", marks: [{ type: "link", attrs: { href: "/p/N1" } }] },
        { type: "text", text: "B", marks: [{ type: "link", attrs: { href: "/p/N1" } }] },
      ],
    }],
    "human:test",
  );
  const refs = extractNodeRefs(tree);
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.text, "AB");
});

test("principalRefTarget 只认 /u/ 前缀", () => {
  assert.equal(principalRefTarget("/u/01M7USER"), "01M7USER");
  assert.equal(principalRefTarget("/p/01M7NODE"), null);
  assert.equal(principalRefTarget("https://x.com/u/01M7USER"), null);
  assert.equal(principalRefTarget("/u/"), null);
});

test("extractPrincipalMentions：支持 /u/ 链接与中文旁 @handle，忽略邮箱且同块去重", () => {
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        author: "agent:bot",
        content: [
          { type: "text", text: "请" },
          { type: "text", text: "@Cheng", marks: [{ type: "link", attrs: { href: "/u/P_CHENG" } }] },
          { type: "text", text: "与 @ops-agent 确认，联系邮箱 ops@example.com 不算提及，重复 @ops-agent 只算一次。" },
        ],
      },
    ],
    "human:fallback",
  );
  const mentions = extractPrincipalMentions(tree);
  assert.equal(mentions.length, 2);
  assert.equal(mentions.find((m) => m.targetPrincipalId === "P_CHENG")?.authorId, "agent:bot");
  assert.equal(mentions.find((m) => m.targetHandle === "ops-agent")?.authorId, "agent:bot");
  assert.ok(mentions[0]!.snippet.includes("@Cheng"));
});
