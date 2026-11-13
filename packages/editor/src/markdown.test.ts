/**
 * Markdown 编解码测试。
 *
 * 重点不是「格式漂亮」，而是往返不丢结构：块树 → Markdown → 块树
 * 之后，块类型序列、标题层级、列表嵌套、内联 marks 必须一致。
 * 块 ID 与作者是导入侧才生成的，所以比较时忽略它们。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree, type BlockTree, type InputBlock } from "@syno/blocks";
import { markdownToInput, parseInline, treeToMarkdown } from "./markdown.js";

function roundTrip(input: InputBlock[]): BlockTree {
  return normalizeTree(markdownToInput(treeToMarkdown(normalizeTree(input, "human:test"))), "human:test");
}

/** 去掉 ID 与作者，只留结构与内容，便于比较 */
function shape(tree: BlockTree): unknown {
  const walk = (ids: string[]): unknown[] =>
    ids.map((id) => {
      const b = tree.blocks[id]!;
      return {
        type: b.type,
        text: b.content.map((n) => n.text ?? "<br>").join(""),
        marks: b.content.flatMap((n) => n.marks ?? []).map((m) => (typeof m === "string" ? m : m.type)),
        props: b.props,
        children: walk(b.children),
      };
    });
  return walk(tree.root);
}

test("Markdown 导出：标题、段落、列表、代码块的基本形状", () => {
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 2 }, text: "标题" },
      { type: "paragraph", text: "正文" },
      { type: "bulletList", children: [{ type: "listItem", children: [{ type: "paragraph", text: "项目" }] }] },
      { type: "codeBlock", props: { language: "ts" }, text: "const a = 1;" },
    ],
    "human:test",
  );
  const md = treeToMarkdown(tree);
  assert.match(md, /^## 标题$/m);
  assert.match(md, /^正文$/m);
  assert.match(md, /^- 项目$/m);
  assert.match(md, /^```ts$/m);
});

test("Markdown 往返：块类型与文字保持一致", () => {
  const input: InputBlock[] = [
    { type: "heading", props: { level: 1 }, text: "一级标题" },
    { type: "paragraph", text: "第一段" },
    { type: "paragraph", text: "第二段" },
    { type: "horizontalRule" },
    {
      type: "bulletList",
      children: [
        { type: "listItem", children: [{ type: "paragraph", text: "甲" }] },
        { type: "listItem", children: [{ type: "paragraph", text: "乙" }] },
      ],
    },
  ];
  const before = normalizeTree(input, "human:test");
  const after = roundTrip(input);
  assert.deepEqual(shape(after), shape(before));
});

test("Markdown 往返：有序列表保留起始编号", () => {
  const after = roundTrip([
    {
      type: "orderedList",
      props: { start: 3 },
      children: [
        { type: "listItem", children: [{ type: "paragraph", text: "三" }] },
        { type: "listItem", children: [{ type: "paragraph", text: "四" }] },
      ],
    },
  ]);
  const listId = after.root[0]!;
  assert.equal(after.blocks[listId]!.props["start"], 3);
  assert.equal(after.blocks[listId]!.children.length, 2);
});

test("Markdown 往返：任务列表保留勾选状态", () => {
  const after = roundTrip([
    {
      type: "taskList",
      children: [
        { type: "taskItem", props: { checked: true }, children: [{ type: "paragraph", text: "做完的" }] },
        { type: "taskItem", props: { checked: false }, children: [{ type: "paragraph", text: "没做的" }] },
      ],
    },
  ]);
  const listId = after.root[0]!;
  const [a, b] = after.blocks[listId]!.children;
  assert.equal(after.blocks[a!]!.props["checked"], true);
  assert.equal(after.blocks[b!]!.props["checked"], false);
});

test("Markdown 往返：引用块内嵌列表", () => {
  const after = roundTrip([
    {
      type: "blockquote",
      children: [
        { type: "paragraph", text: "引用里的话" },
        {
          type: "bulletList",
          children: [{ type: "listItem", children: [{ type: "paragraph", text: "引用里的项" }] }],
        },
      ],
    },
  ]);
  const quoteId = after.root[0]!;
  assert.equal(after.blocks[quoteId]!.type, "blockquote");
  const kinds = after.blocks[quoteId]!.children.map((id) => after.blocks[id]!.type);
  assert.deepEqual(kinds, ["paragraph", "bulletList"]);
});

test("Markdown 往返：内联粗体/斜体/删除线/行内代码/链接", () => {
  const md = "**粗** 与 *斜* 与 ~~删~~ 与 `code` 与 [链接](https://example.com)";
  const nodes = parseInline(md);
  const byText = new Map(nodes.filter((n) => n.type === "text").map((n) => [n.text, n]));
  const marksOf = (t: string) =>
    (byText.get(t)?.marks ?? []).map((m) => (typeof m === "string" ? m : m.type));

  assert.ok(marksOf("粗").includes("bold"));
  assert.ok(marksOf("斜").includes("italic"));
  assert.ok(marksOf("删").includes("strike"));
  assert.ok(marksOf("code").includes("code"));
  assert.ok(marksOf("链接").includes("link"));

  const link = nodes.find((n) => n.marks?.some((m) => typeof m !== "string" && m.type === "link"));
  assert.deepEqual(
    link?.marks?.find((m) => typeof m !== "string" && m.type === "link"),
    { type: "link", attrs: { href: "https://example.com" } },
  );
});

test("Markdown 导入：转义字符还原为字面量", () => {
  const nodes = parseInline("\\*不是斜体\\* 与 2 \\* 3");
  const text = nodes.map((n) => n.text ?? "").join("");
  assert.equal(text, "*不是斜体* 与 2 * 3");
  assert.equal(nodes.every((n) => !n.marks || n.marks.length === 0), true);
});

test("Markdown 导入：行首被转义的标记不会变成块", () => {
  const blocks = markdownToInput("\\# 不是标题\n\n普通段落");
  assert.deepEqual(blocks.map((b) => b.type), ["paragraph", "paragraph"]);
  assert.equal(blocks[0]!.content![0]!.text, "# 不是标题");
});

test("Markdown 导入：代码块内容原样保留，不解析内联", () => {
  const blocks = markdownToInput("```\n**不该变粗**\n```");
  assert.equal(blocks[0]!.type, "codeBlock");
  assert.equal(blocks[0]!.content![0]!.text, "**不该变粗**");
});

test("Markdown 往返：含反引号的代码块围栏自动加长", () => {
  const after = roundTrip([{ type: "codeBlock", text: "包含 ``` 三反引号" }]);
  assert.equal(after.blocks[after.root[0]!]!.content[0]!.text, "包含 ``` 三反引号");
});

test("Markdown 导入：连续空行不产生空段落", () => {
  const blocks = markdownToInput("第一段\n\n\n\n第二段");
  assert.deepEqual(blocks.map((b) => b.type), ["paragraph", "paragraph"]);
});

test("Markdown 往返：嵌套列表层级保持", () => {
  const after = roundTrip([
    {
      type: "bulletList",
      children: [
        {
          type: "listItem",
          children: [
            { type: "paragraph", text: "外层" },
            {
              type: "bulletList",
              children: [{ type: "listItem", children: [{ type: "paragraph", text: "内层" }] }],
            },
          ],
        },
      ],
    },
  ]);
  const outerId = after.root[0]!;
  const itemId = after.blocks[outerId]!.children[0]!;
  const kinds = after.blocks[itemId]!.children.map((id) => after.blocks[id]!.type);
  assert.deepEqual(kinds, ["paragraph", "bulletList"]);
  const innerList = after.blocks[itemId]!.children[1]!;
  assert.equal(after.blocks[innerList]!.type, "bulletList");
});
