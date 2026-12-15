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
import { docToTree, treeToDoc, validateTree } from "./codec.js";
import {
  markdownToInput,
  markdownToInputWithReport,
  normalizeMathLatex,
  parseInline,
  treeToMarkdown,
} from "./markdown.js";
import { replaceEmojiShortcodes } from "./emoji.js";
import { getSchema } from "./schema.js";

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

/* ------------------- M1-14 新增块类型的往返 ------------------- */

test("Markdown 往返：表格结构按行/单元格还原", () => {
  const cell = (text: string): InputBlock => ({
    type: "tableCell",
    children: [{ type: "paragraph", text }],
  });
  const after = roundTrip([
    {
      type: "table",
      children: [
        { type: "tableRow", children: [cell("姓名"), cell("年龄")] },
        { type: "tableRow", children: [cell("张三"), cell("30")] },
      ],
    },
  ]);
  const tableId = after.root[0]!;
  assert.equal(after.blocks[tableId]!.type, "table");
  const rows = after.blocks[tableId]!.children.map((id) => after.blocks[id]!);
  assert.equal(rows.length, 2, "两行都要在");
  assert.equal(rows[0]!.children.length, 2, "两列都要在");

  const firstCell = after.blocks[rows[1]!.children[0]!]!;
  const para = after.blocks[firstCell.children[0]!]!;
  assert.equal(para.content[0]!.text, "张三");
});

test("Markdown 导出：表格写成 GFM 管道表并有分隔行", () => {
  const md = treeToMarkdown(
    normalizeTree(
      [
        {
          type: "table",
          children: [
            {
              type: "tableRow",
              children: [
                { type: "tableCell", children: [{ type: "paragraph", text: "甲" }] },
                { type: "tableCell", children: [{ type: "paragraph", text: "乙" }] },
              ],
            },
          ],
        },
      ],
      "human:test",
    ),
  );
  assert.match(md, /^\| 甲 \| 乙 \|$/m);
  assert.match(md, /^\| --- \| --- \|$/m);
});

test("Markdown 往返：单元格里的 | 不会把表格切错列", () => {
  const after = roundTrip([
    {
      type: "table",
      children: [
        {
          type: "tableRow",
          children: [
            { type: "tableCell", children: [{ type: "paragraph", text: "a|b" }] },
            { type: "tableCell", children: [{ type: "paragraph", text: "c" }] },
          ],
        },
      ],
    },
  ]);
  const tableId = after.root[0]!;
  const row = after.blocks[after.blocks[tableId]!.children[0]!]!;
  assert.equal(row.children.length, 2, "仍是两列");
  const cellId = row.children[0]!;
  const para = after.blocks[after.blocks[cellId]!.children[0]!]!;
  assert.equal(para.content.map((n) => n.text).join(""), "a|b");
});

test("Markdown 往返：图片的 src 与 alt 保留", () => {
  const after = roundTrip([
    { type: "image", props: { src: "https://example.com/a.png", alt: "示意图" } },
    { type: "paragraph", text: "图后正文" },
  ]);
  const imgId = after.root[0]!;
  assert.equal(after.blocks[imgId]!.type, "image");
  assert.equal(after.blocks[imgId]!.props["src"], "https://example.com/a.png");
  assert.equal(after.blocks[imgId]!.props["alt"], "示意图");
});

test("Markdown 导出：没有 src 的图片不写成坏链接", () => {
  const md = treeToMarkdown(normalizeTree([{ type: "image", props: { alt: "空的" } }], "human:test"));
  assert.ok(!md.includes("![]("), `不该出现坏链接：${md}`);
  assert.match(md, /图片缺少 src/);
});

test("Markdown 往返：强调块的色调与正文都保留", () => {
  const after = roundTrip([
    {
      type: "callout",
      props: { tone: "warn" },
      children: [{ type: "paragraph", text: "注意这里" }],
    },
  ]);
  const id = after.root[0]!;
  assert.equal(after.blocks[id]!.type, "callout");
  assert.equal(after.blocks[id]!.props["tone"], "warn");
  const inner = after.blocks[after.blocks[id]!.children[0]!]!;
  assert.equal(inner.content[0]!.text, "注意这里");
});

test("Markdown 往返：折叠块的摘要、展开状态与正文保留", () => {
  const after = roundTrip([
    {
      type: "toggle",
      props: { summary: "展开看看", open: false },
      children: [{ type: "paragraph", text: "里面的话" }],
    },
  ]);
  const id = after.root[0]!;
  assert.equal(after.blocks[id]!.type, "toggle");
  assert.equal(after.blocks[id]!.props["summary"], "展开看看");
  assert.equal(after.blocks[id]!.props["open"], false);
});

test("Markdown 导入：普通引用块不会被误认成强调块", () => {
  const blocks = markdownToInput("> 只是一段引用\n");
  assert.equal(blocks[0]!.type, "blockquote");
});

test("Markdown 导入：只有竖线的正文不会被误认成表格", () => {
  const blocks = markdownToInput("这里有一个 | 竖线，但不是表格\n");
  assert.equal(blocks[0]!.type, "paragraph");
});

/* ------------------- 块 ID 导出的三个档位 ------------------- */

const idTree = () => normalizeTree(
  [
    { type: "paragraph", text: "第一段" },
    { type: "paragraph", text: "第二段" },
  ],
  "human:test",
);

test("块 ID 导出：none 不产生任何注释", () => {
  const md = treeToMarkdown(idTree(), { blockIds: "none" });
  assert.ok(!md.includes("<!--"), md);
  assert.match(md, /第一段/);
});

test("块 ID 导出：all 给每个根块都挂注释", () => {
  const tree = idTree();
  const md = treeToMarkdown(tree, { blockIds: "all" });
  for (const id of tree.root) assert.ok(md.includes(`<!-- b:${id} -->`), `缺 ${id}：${md}`);
});

test("块 ID 导出：referenced 只挂被 ((id)) 引用的块", () => {
  const tree = idTree();
  const [a, b] = tree.root;
  // 在第二段里引用第一块
  const target = tree.blocks[a!]!;
  tree.blocks[b!] = {
    ...tree.blocks[b!]!,
    content: [{ type: "text", text: `见 ((${a}))` }],
  };
  const md = treeToMarkdown(tree, { blockIds: "referenced" });
  assert.ok(md.includes(`<!-- b:${a} -->`), `被引用的块该带注释：${md}`);
  assert.ok(!md.includes(`<!-- b:${b} -->`), `没被引用的块不该带：${md}`);
  assert.ok(target);
});

test("块 ID 注释不参与往返：导入后不会变成正文", () => {
  const tree = idTree();
  const md = treeToMarkdown(tree, { blockIds: "all" });
  const back = roundTrip(markdownToInput(md) as InputBlock[]);
  assert.equal(back.root.length, 2, `块数变了：${JSON.stringify(back.root)}`);
  for (const id of back.root) {
    const text = back.blocks[id]!.content.map((n) => n.text ?? "").join("");
    assert.ok(!text.includes("<!--"), `注释漏进了正文：${text}`);
  }
});

test("块 ID 注释不会把前一段吞成同一段", () => {
  const blocks = markdownToInput("正文一\n\\<!-- 不是注释 -->\n");
  assert.equal(blocks.length, 1);
  const md = "正文一\n<!-- b:01ARZ3NDEKTSV4RRFFQ69G5FAV -->\n";
  assert.equal(markdownToInput(md).length, 1);
});

/* ------------------- 来自 Editor.md 测试文档（gist）的写法 ------------------- */

const marksOf = (n: { marks?: unknown[] } | undefined) =>
  (n?.marks ?? []).map((m) => (typeof m === "string" ? m : (m as { type: string }).type));
const hrefOf = (n: { marks?: unknown[] } | undefined) =>
  ((n?.marks ?? []).find((m) => typeof m !== "string") as { attrs?: { href?: string } } | undefined)?.attrs?.href;
const plain = (nodes: { text?: string }[]) => nodes.map((n) => n.text ?? "").join("");

test("gist：setext 标题（=== / ---）", () => {
  const blocks = markdownToInput("This is an H1\n=============\n\nThis is an H2\n-------------\n");
  assert.deepEqual(
    blocks.map((b) => [b.type, b.props?.["level"], plain(b.content ?? [])]),
    [
      ["heading", 1, "This is an H1"],
      ["heading", 2, "This is an H2"],
    ],
  );
  // 段落前空行后的 --- 仍是分隔线
  assert.equal(markdownToInput("正文\n\n---\n")[1]!.type, "horizontalRule");
});

test("gist：一行多张图、图片外包链接 → 多个图片块", () => {
  const blocks = markdownToInput("![](a.svg) ![b](b.svg)\n\n[![](c.jpg)](https://x.com/c.jpg \"封面\")\n");
  assert.deepEqual(
    blocks.map((b) => [b.type, b.props?.["src"], b.props?.["alt"]]),
    [
      ["image", "a.svg", ""],
      ["image", "b.svg", "b"],
      ["image", "c.jpg", ""],
    ],
  );
});

test("gist：链接标题不混进地址，括号配平", () => {
  const nodes = parseInline('[带标题](http://localhost/ "标题") 与 [维基](https://w.org/A_(b))');
  assert.equal(hrefOf(nodes[0]), "http://localhost/");
  assert.equal(hrefOf(nodes.find((n) => n.text === "维基")), "https://w.org/A_(b)");
});

test("gist：引用链接，定义行不进正文", () => {
  const blocks = markdownToInput("[锚点链接][anchor-id] 与 [Anchor-ID]\n\n[anchor-id]: http://www.this-anchor-link.com/\n");
  assert.equal(blocks.length, 1);
  const links = blocks[0]!.content!.filter((n) => marksOf(n).includes("link"));
  assert.deepEqual(
    links.map((n) => [n.text, hrefOf(n)]),
    [
      ["锚点链接", "http://www.this-anchor-link.com/"],
      ["Anchor-ID", "http://www.this-anchor-link.com/"],
    ],
  );
  // 没定义的 [x] 原样保留
  assert.equal(plain(markdownToInput("[UNDEF]")[0]!.content!), "[UNDEF]");
});

test("gist：<url> 自动链接与 GFM 裸链接、邮箱", () => {
  const nodes = parseInline("直接链接：<https://github.com> 与 https://baidu.com。邮箱 test.test@gmail.com");
  const links = nodes.filter((n) => marksOf(n).includes("link")).map((n) => [n.text, hrefOf(n)]);
  assert.deepEqual(links, [
    ["https://github.com", "https://github.com"],
    ["https://baidu.com", "https://baidu.com"],
    ["test.test@gmail.com", "mailto:test.test@gmail.com"],
  ]);
  // 链接文字里的网址不再套一层
  const inner = parseInline("[https://a.com](https://b.com)");
  assert.equal(inner.length, 1);
  assert.equal(hrefOf(inner[0]), "https://b.com");
});

test("gist：缩进代码块；缩进不能打断段落", () => {
  const blocks = markdownToInput("说明：\n\n    <?php\n        echo 1;\n    ?>\n\n正文\n    续行\n");
  assert.equal(blocks[1]!.type, "codeBlock");
  assert.equal(plain(blocks[1]!.content!), "<?php\n    echo 1;\n?>");
  assert.equal(blocks[2]!.type, "paragraph");
  assert.match(plain(blocks[2]!.content!), /续行/);
});

test("gist：反斜杠只转义 ASCII 标点；行尾反斜杠是硬换行", () => {
  assert.equal(plain(parseInline("\\sqrt{3x} 与 \\*星\\*")), "\\sqrt{3x} 与 *星*");
  const p = markdownToInput("q\\\nd\n")[0]!;
  assert.deepEqual(
    p.content!.map((n) => n.type),
    ["text", "hardBreak", "text"],
  );
  assert.equal(plain(p.content!), "qd");
});

test("gist：HTML 实体解码，未知实体与代码里的实体原样保留", () => {
  assert.equal(plain(parseInline("&copy; &amp; &lt; X&sup2; &#169; &#xA9; &nosuch;")), "© & < X² © © &nosuch;");
  assert.equal(parseInline("`&amp;`")[0]!.text, "&amp;");
});

test("gist：***粗斜体***、___粗斜体___、snake_case 不变斜体", () => {
  for (const md of ["***粗斜体***", "___粗斜体___"]) {
    const nodes = parseInline(md);
    assert.equal(nodes.length, 1, md);
    assert.deepEqual(marksOf(nodes[0]).sort(), ["bold", "italic"], md);
  }
  const snake = parseInline("snake_case_name 与 _斜_");
  assert.equal(snake[0]!.text, "snake_case_name 与 ");
  assert.deepEqual(marksOf(snake[0]), []);
  assert.deepEqual(marksOf(snake[1]), ["italic"]);
});

test("往返：字面的 &copy; 与含空格的链接地址不走样", () => {
  const after = roundTrip([
    {
      type: "paragraph",
      content: [
        { type: "text", text: "写作 &copy; 即 " },
        { type: "text", text: "链接", marks: [{ type: "link", attrs: { href: "a b(.md" } }] },
      ],
    },
  ]);
  const content = after.blocks[after.root[0]!]!.content;
  assert.equal(content[0]!.text, "写作 &copy; 即 ");
  assert.equal(hrefOf(content[1]), "a b(.md");
});

test("gist：非白名单 HTML 属性里的网址不当裸链接，白名单 <a> 正常建链，空地址链接只留文字", () => {
  const safeLink = parseInline('<a href="https://oschina.net">hhh</a>');
  assert.equal(safeLink.some((n) => marksOf(n).includes("link")), true);
  assert.equal(hrefOf(safeLink[0]), "https://oschina.net");
  assert.equal(plain(safeLink), "hhh");

  const nonWhitelist = parseInline('<div data-url="https://oschina.net">hhh</div>');
  assert.equal(nonWhitelist.some((n) => marksOf(n).includes("link")), false);
  assert.equal(plain(nonWhitelist), '<div data-url="https://oschina.net">hhh</div>');

  const empty = parseInline("[links]() 与 [test link](#)");
  assert.deepEqual(marksOf(empty[0]), []);
  assert.equal(hrefOf(empty.find((n) => n.text === "test link")), "#");
});

test("单独一行 > 的空引用：补空段落，空容器会让整篇文档投影失败", () => {
  const blocks = markdownToInput("| a | b |\n| --- | --- |\n| 1 | 2 |\n\n> \n\n### 下一节\n");
  assert.deepEqual(blocks.map((b) => b.type), ["table", "blockquote", "heading"]);
  assert.deepEqual(blocks[1]!.children, [{ type: "paragraph", content: [] }]);
  const toggle = markdownToInput("<details>\n</details>\n");
  assert.equal(toggle[0]!.children!.length, 1);
});

test("行内代码外面套粗体/链接：code 排斥其他 mark，粗体让位、链接保留", () => {
  const bold = parseInline("**`--cores 1`**");
  assert.deepEqual(marksOf(bold[0]), ["code"]);
  const link = parseInline("[`all`](#大模型测试)");
  assert.deepEqual(marksOf(link[0]), ["link"]);
  assert.equal(hrefOf(link[0]), "#大模型测试");
});

// ── 导入报告：不支持的写法要告诉用户，而不是悄悄降级 ──

const kinds = (md: string) => markdownToInputWithReport(md).warnings.map((w) => w.kind);

test("报告：常见不支持写法各报一条，带次数和例子", () => {
  const { warnings } = markdownToInputWithReport(
    "文字 ![a](b.png) 和 ![c](d.png)\n\n<div>盒</div> <iframe src=\"https://x.com\"></iframe> <b>粗</b> <br> <u>下</u>\n\n脚注[^1]\n\n[^1]: 注释\n\n$$x_1^2$$",
  );
  assert.deepEqual(
    warnings.map((w) => [w.kind, w.count]),
    [["inline-image", 2], ["html", 2], ["footnote", 2]],
  );
  assert.equal(warnings.find((w) => w.kind === "html")!.sample, "<div>");
  for (const w of warnings) assert.ok(w.message && w.hint);
});

test("报告：支持的写法不报", () => {
  assert.deepEqual(
    kinds("[TOC]\n\n# 标题\n\n![图](a.png)\n\n<u>下划线</u> <https://a.com> [x][1]\n\n[1]: https://b.com\n\n<details>\n<summary>s</summary>\n\n内容\n</details>\n\n```js\nlet a\n```"),
    [],
  );
});

test("报告：代码块、<details> 没闭合", () => {
  assert.deepEqual(kinds("```js\nlet a = 1\n\n# 不是标题"), ["unclosed-fence"]);
  assert.deepEqual(kinds("<details>\n<summary>s</summary>\n内容"), ["unclosed-details"]);
});

test("报告：代码里的 HTML、公式不报", () => {
  assert.deepEqual(kinds("`<div>` 和 `$$a$$`\n\n```html\n<div></div>\n```"), []);
});

test("行内 $$ 公式解析为 inlineMath，下划线不当斜体且不触发过时警告", () => {
  assert.deepEqual(parseInline("$$a_1 + b_1$$"), [{ type: "inlineMath", latex: "a_1 + b_1" }]);
  assert.deepEqual(kinds("行内公式 $$a_1 + b_1$$ 正常渲染"), []);
});

test("脚注定义不当链接定义吃掉", () => {
  const blocks = markdownToInput("正文[^1]\n\n[^1]: 注释内容");
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[1], { type: "paragraph", content: [{ type: "text", text: "[^1]: 注释内容" }] });
});

test("像块开头却没被认领的行不丢", () => {
  const blocks = markdownToInput("![a](b))");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.type, "paragraph");
});

test("报告不影响 markdownToInput 的后续调用", () => {
  markdownToInputWithReport("<span>x</span>");
  assert.deepEqual(markdownToInput("<span>x</span>"), [{ type: "paragraph", content: [{ type: "text", text: "<span>x</span>" }] }]);
});

/* ------------------- N2-A：callout icon/tone、toggle 富文本标题、图片 caption、highlight/textStyle ------------------- */

test("Markdown 往返：强调块自定义 icon 与 Notion 色调保留，默认图标保持干净 [!tone]", () => {
  const withIcon = roundTrip([
    {
      type: "callout",
      props: { tone: "blue", icon: "📌" },
      children: [{ type: "paragraph", text: "蓝底自定义图标" }],
    },
  ]);
  const b1 = withIcon.blocks[withIcon.root[0]!]!;
  assert.equal(b1.type, "callout");
  assert.equal(b1.props["tone"], "blue");
  assert.equal(b1.props["icon"], "📌");

  const defaultIconMd = treeToMarkdown(
    normalizeTree(
      [{ type: "callout", props: { tone: "tip", icon: "💡" }, children: [{ type: "paragraph", text: "默认图标" }] }],
      "human:test",
    ),
  );
  assert.match(defaultIconMd, /^> \[!tip\]$/m);
});

test("Markdown 往返：折叠块富文本标题保留 summary 与 summaryContent", () => {
  const after = roundTrip([
    {
      type: "toggle",
      props: {
        summary: "重要说明",
        summaryContent: [
          { type: "text", text: "重要", marks: ["bold"] },
          { type: "text", text: "说明" },
        ],
        open: true,
      },
      children: [{ type: "paragraph", text: "正文" }],
    },
  ]);
  const block = after.blocks[after.root[0]!]!;
  assert.equal(block.type, "toggle");
  assert.equal(block.props["summary"], "重要说明");
  assert.deepEqual(block.props["summaryContent"], [
    { type: "text", text: "重要", marks: ["bold"] },
    { type: "text", text: "说明" },
  ]);
});

test("Markdown 往返：图片 caption 通过 title 语法保留", () => {
  const after = roundTrip([
    { type: "image", props: { src: "https://example.com/a.png", alt: "架构", caption: "2026 版架构图" } },
  ]);
  const img = after.blocks[after.root[0]!]!;
  assert.equal(img.props["src"], "https://example.com/a.png");
  assert.equal(img.props["alt"], "架构");
  assert.equal(img.props["caption"], "2026 版架构图");
});

test("Markdown 往返：highlight 保留颜色且不触发 html 警告，textStyle 安全降级不丢字", () => {
  const after = roundTrip([
    {
      type: "paragraph",
      content: [
        { type: "text", text: "默认高亮", marks: ["highlight"] },
        { type: "text", text: " 与 " },
        { type: "text", text: "黄底", marks: [{ type: "highlight", attrs: { color: "#fef3c7" } }] },
        { type: "text", text: " 与 " },
        { type: "text", text: "彩色粗体", marks: ["bold", { type: "textStyle", attrs: { color: "#e03e3e" } }] },
      ],
    },
  ]);
  const content = after.blocks[after.root[0]!]!.content;
  assert.deepEqual(content[0], { type: "text", text: "默认高亮", marks: ["highlight"] });
  assert.deepEqual(content[2], { type: "text", text: "黄底", marks: [{ type: "highlight", attrs: { color: "#fef3c7" } }] });
  assert.deepEqual(content[4], { type: "text", text: "彩色粗体", marks: ["bold"] });

  assert.deepEqual(kinds('<mark>高亮</mark> 和 <mark data-color="#fef3c7">带色高亮</mark>'), []);
});

test("Markdown 往返：toc 目录块序列化为 [TOC]，导入大小写不敏感还原且不报警告", () => {
  const tree = normalizeTree(
    [
      { type: "toc" },
      { type: "heading", props: { level: 1 }, text: "第一章" },
      { type: "paragraph", text: "正文段落" },
    ],
    "human:test",
  );
  const md = treeToMarkdown(tree);
  assert.match(md, /^\[TOC\]$/m);

  const after = roundTrip([
    { type: "toc" },
    { type: "heading", props: { level: 2 }, text: "小节" },
  ]);
  assert.equal(after.blocks[after.root[0]!]!.type, "toc");
  assert.equal(after.blocks[after.root[1]!]!.type, "heading");

  // 大小写不敏感与无空行紧邻段落
  const parsed = markdownToInput("前文\n[toc]\n后文\n\n[ToC]");
  assert.deepEqual(
    parsed.map((b) => b.type),
    ["paragraph", "toc", "paragraph", "toc"],
  );
  assert.deepEqual(kinds("[TOC]\n\n[toc]"), []);
});

test("Markdown 往返：inlineDatabase 序列化为 ::database{...} 并无损还原（含 viewConfig）", () => {
  const viewConfig = { groupBy: "status", filters: [{ field: "owner", op: "eq", value: "甲" }] };
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 2 }, text: "需求清单" },
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JDB000000000000000000010",
          viewType: "table",
          linked: false,
        },
      },
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JDB000000000000000000011",
          viewType: "kanban",
          linked: true,
          viewConfig,
        },
      },
    ],
    "human:test",
  );
  const md = treeToMarkdown(tree);
  assert.match(
    md,
    /^::database\{collectionId="01JDB000000000000000000010" viewType="table" linked="false"\}$/m,
  );
  assert.match(
    md,
    /^::database\{collectionId="01JDB000000000000000000011" viewType="kanban" linked="true" viewConfig=".*"\}$/m,
  );

  const after = roundTrip([
    {
      type: "inlineDatabase",
      props: {
        collectionId: "01JDB000000000000000000010",
        viewType: "calendar",
        linked: false,
      },
    },
    {
      type: "inlineDatabase",
      props: {
        collectionId: "01JDB000000000000000000011",
        viewType: "list",
        linked: true,
        viewConfig,
      },
    },
  ]);
  const b0 = after.blocks[after.root[0]!]!;
  const b1 = after.blocks[after.root[1]!]!;
  assert.equal(b0.type, "inlineDatabase");
  assert.equal(b0.props["collectionId"], "01JDB000000000000000000010");
  assert.equal(b0.props["viewType"], "calendar");
  assert.equal(b0.props["linked"], false);
  assert.equal("viewConfig" in b0.props, false);

  assert.equal(b1.type, "inlineDatabase");
  assert.equal(b1.props["collectionId"], "01JDB000000000000000000011");
  assert.equal(b1.props["viewType"], "list");
  assert.equal(b1.props["linked"], true);
  assert.deepEqual(b1.props["viewConfig"], viewConfig);

  // 紧邻段落无空行、属性乱序/省略默认值均正确解析，且零警告
  const raw = '前文段落\n::database{linked="true" collectionId="01JDB99"}\n后文段落';
  const parsed = markdownToInput(raw);
  assert.deepEqual(
    parsed.map((b) => b.type),
    ["paragraph", "inlineDatabase", "paragraph"],
  );
  assert.deepEqual(parsed[1]!.props, {
    collectionId: "01JDB99",
    viewType: "table",
    linked: true,
  });
  assert.deepEqual(kinds(raw), []);
});

test("Markdown 往返（N6-A）：mathBlock / inlineMath / bookmark / fileBlock / subpage / toggle(level) / columnList", () => {
  const after = roundTrip([
    {
      type: "toggle",
      props: { summary: "三级折叠标题", open: true, level: 3 },
      children: [{ type: "paragraph", text: "折叠内正文" }],
    },
    {
      type: "columnList",
      children: [
        {
          type: "column",
          props: { width: 0.4 },
          children: [{ type: "paragraph", text: "左栏文字" }],
        },
        {
          type: "column",
          props: { width: 0.6 },
          children: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "内联公式 " },
                { type: "inlineMath", latex: "a^2 + b^2 = c^2" },
                { type: "text", text: " 与 " },
                {
                  type: "text",
                  text: "带评论文字",
                  marks: [{ type: "comment", attrs: { commentId: "01JCMT1" } }],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      type: "mathBlock",
      props: { latex: "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}" },
    },
    {
      type: "bookmark",
      props: {
        url: "https://example.com/guide",
        title: "开发指南",
        description: "详细文档说明",
        favicon: "https://example.com/icon.png",
        image: "https://example.com/card.png",
      },
    },
    {
      type: "fileBlock",
      props: {
        fileId: "01JFILE1",
        name: "spec.zip",
        size: 8192,
        mimeType: "application/zip",
        caption: "规格归档",
      },
    },
    {
      type: "subpage",
      props: {
        nodeId: "01JSUB1",
        title: "架构子页",
        icon: "🧩",
      },
    },
  ]);

  const [toggleId, colListId, mathId, bmId, fileId, subId] = after.root;
  assert.equal(after.blocks[toggleId!]!.type, "toggle");
  assert.equal(after.blocks[toggleId!]!.props["level"], 3);
  assert.equal(after.blocks[toggleId!]!.props["summary"], "三级折叠标题");

  const colList = after.blocks[colListId!]!;
  assert.equal(colList.type, "columnList");
  assert.equal(colList.children.length, 2);
  const col0 = after.blocks[colList.children[0]!]!;
  const col1 = after.blocks[colList.children[1]!]!;
  assert.equal(col0.props["width"], 0.4);
  assert.equal(col1.props["width"], 0.6);
  const col1Para = after.blocks[col1.children[0]!]!;
  assert.ok(col1Para.content.some((n) => n.type === "inlineMath" && n.latex === "a^2 + b^2 = c^2"));
  assert.ok(col1Para.content.map((n) => n.text ?? "").join("").includes("带评论文字"));

  assert.equal(after.blocks[mathId!]!.type, "mathBlock");
  assert.equal(after.blocks[mathId!]!.props["latex"], "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}");

  assert.equal(after.blocks[bmId!]!.type, "bookmark");
  assert.equal(after.blocks[bmId!]!.props["url"], "https://example.com/guide");
  assert.equal(after.blocks[bmId!]!.props["title"], "开发指南");

  assert.equal(after.blocks[fileId!]!.type, "fileBlock");
  assert.equal(after.blocks[fileId!]!.props["fileId"], "01JFILE1");
  assert.equal(after.blocks[fileId!]!.props["name"], "spec.zip");
  assert.equal(after.blocks[fileId!]!.props["size"], 8192);

  assert.equal(after.blocks[subId!]!.type, "subpage");
  assert.equal(after.blocks[subId!]!.props["nodeId"], "01JSUB1");
  assert.equal(after.blocks[subId!]!.props["title"], "架构子页");
  assert.equal(after.blocks[subId!]!.props["icon"], "🧩");
});

/* ------------------- R2 (#5)：公式、表格表头/对齐/归一化、安全内联 HTML ------------------- */

test("R2-公式：单行 $$、多行 $$、```math 与 ```katex 围栏均解析为 mathBlock，零过时警告并无损往返", () => {
  const md = [
    "前段文字",
    "$$E = mc^2$$",
    "",
    "$$",
    "\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
    "$$",
    "",
    "```math",
    "a^2 + b^2 = c^2",
    "```",
    "",
    "```KaTeX",
    "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}",
    "```",
    "",
    "行内 $x^2$ 与双美元 $$\\alpha + \\beta$$",
  ].join("\n");

  const { blocks, warnings } = markdownToInputWithReport(md);
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["paragraph", "mathBlock", "mathBlock", "mathBlock", "mathBlock", "paragraph"],
  );
  assert.equal(blocks[1]!.props?.["latex"], "E = mc^2");
  assert.equal(blocks[2]!.props?.["latex"], "\\int_0^1 x^2 \\, dx = \\frac{1}{3}");
  assert.equal(blocks[3]!.props?.["latex"], "a^2 + b^2 = c^2");
  assert.equal(blocks[4]!.props?.["latex"], "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}");

  const lastContent = blocks[5]!.content!;
  assert.ok(lastContent.some((n) => n.type === "inlineMath" && n.latex === "x^2"));
  assert.ok(lastContent.some((n) => n.type === "inlineMath" && n.latex === "\\alpha + \\beta"));

  // 验证 schema 校验与 treeToMarkdown 往返
  const schema = getSchema();
  const tree = normalizeTree(blocks, "human:test");
  validateTree(tree, schema);
  const exported = treeToMarkdown(tree, { blockIds: "none" });
  assert.match(exported, /\$\$\nE = mc\^2\n\$\$/);
  assert.match(exported, /\$x\^2\$/);
  const reimported = markdownToInput(exported);
  assert.equal(reimported[1]!.type, "mathBlock");
  assert.equal(reimported[1]!.props?.["latex"], "E = mc^2");
});

test("R2-表格：首行生成 tableHeader、保留列对齐（left/center/right）、缺列补齐超列截断，全链路无损往返", () => {
  const md = [
    "| 名称 | 居中列 | 数值 | 默认列 |",
    "| :--- | :---: | ---: | --- |",
    "| 甲 | 中 | 100 | 备注 |",
    "| 乙 | 少两列 |",
    "| 丙 | 中 | 300 | 正常 | 多余列应截断 |",
  ].join("\n");

  const blocks = markdownToInput(md);
  assert.equal(blocks.length, 1);
  const table = blocks[0]!;
  assert.equal(table.type, "table");
  assert.equal(table.children!.length, 4);

  // 第 0 行为 tableHeader + 对应 align
  const headerCells = table.children![0]!.children!;
  assert.deepEqual(
    headerCells.map((c) => [c.type, c.props?.["align"] ?? null]),
    [
      ["tableHeader", "left"],
      ["tableHeader", "center"],
      ["tableHeader", "right"],
      ["tableHeader", null],
    ],
  );

  // 数据行统一归一化为 4 列 tableCell 并继承列对齐
  for (const row of table.children!.slice(1)) {
    assert.equal(row.children!.length, 4);
    assert.deepEqual(
      row.children!.map((c) => [c.type, c.props?.["align"] ?? null]),
      [
        ["tableCell", "left"],
        ["tableCell", "center"],
        ["tableCell", "right"],
        ["tableCell", null],
      ],
    );
  }
  // 缺列行补空段落、超列行截断
  assert.deepEqual(table.children![2]!.children![2]!.children, [{ type: "paragraph", content: [] }]);
  assert.equal(plain(table.children![3]!.children![3]!.children![0]!.content ?? []), "正常");

  // 全链路：markdownToInput -> normalizeTree -> treeToDoc -> PM -> docToTree -> treeToMarkdown
  const schema = getSchema();
  const tree = normalizeTree(blocks, "human:test");
  const pmDoc = schema.nodeFromJSON(treeToDoc(tree, schema));
  pmDoc.check();
  const pmHeaderRow = pmDoc.child(0).child(0);
  assert.equal(pmHeaderRow.child(0).type.name, "tableHeader");
  assert.equal(pmHeaderRow.child(0).attrs["align"], "left");
  assert.equal(pmHeaderRow.child(1).attrs["align"], "center");
  assert.equal(pmHeaderRow.child(2).attrs["align"], "right");
  assert.equal(pmHeaderRow.child(3).attrs["align"], null);

  const backTree = docToTree(pmDoc, { authorFallback: "human:test" });
  const exported = treeToMarkdown(backTree, { blockIds: "none" });
  assert.match(exported, /^\| :--- \| :---: \| ---: \| --- \|$/m);
});

test("缩进表格保留单元格行内语法和对齐，经过 ProseMirror 后可无损导出", () => {
  const md = [
    "  | **左** | *中* | `右` |",
    "  | :--- | :---: | ---: |",
    "  | [链接](https://example.com) | $x^2$ 和 $$E=mc^2$$ | `a<br>b\\|c`<br>尾行 |",
    "  | 字面 | \\$x\\$ | 尾部\\|",
  ].join("\n");
  const schema = getSchema();
  const tree = normalizeTree(markdownToInput(md), "human:test");
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  doc.check();
  const table = doc.child(0);
  assert.equal(table.type.name, "table");
  assert.equal(table.childCount, 3);
  table.forEach((row) => {
    assert.deepEqual(row.content.content.map((cell) => cell.attrs["align"]), ["left", "center", "right"]);
  });
  assert.deepEqual(table.child(0).content.content.map((cell) => cell.firstChild?.firstChild?.marks[0]?.type.name), [
    "bold", "italic", "code",
  ]);
  const row = table.child(1);
  assert.equal(row.child(0).firstChild?.firstChild?.marks[0]?.attrs["href"], "https://example.com");
  assert.deepEqual(row.child(1).firstChild?.content.content.filter((node) => node.type.name === "inlineMath")
    .map((node) => node.attrs["latex"]), ["x^2", "E=mc^2"]);
  assert.equal(row.child(2).firstChild?.textContent, "a<br>b|c");
  assert.equal(row.child(2).lastChild?.textContent, "尾行");
  assert.equal(table.child(2).child(1).textContent, "$x$");
  assert.equal(table.child(2).child(2).textContent, "尾部|");
  const exported = treeToMarkdown(docToTree(doc, { authorFallback: "human:test" }), { blockIds: "none" });
  const imported = normalizeTree(markdownToInput(exported), "human:test");
  const importedDoc = schema.nodeFromJSON(treeToDoc(imported, schema));
  assert.deepEqual(importedDoc.textContent, doc.textContent);
  assert.deepEqual(shape(imported), shape(tree));
  const importedRow = importedDoc.child(0).child(1);
  assert.ok(importedRow.child(0).firstChild?.content.eq(row.child(0).firstChild!.content));
  assert.ok(importedRow.child(1).firstChild?.content.eq(row.child(1).firstChild!.content));
});

test("表格单元格的 HTML 换行隔开价格并保留行内公式", () => {
  for (const br of ["<br>", "<br />", "<BR/>"]) {
    const md = `| 价格 | 公式 |
| --- | --- |
|$5${br}$10|$x^2$${br}\`a<br>b\`|`;
    const table = markdownToInput(md)[0]!;
    const [prices, formulas] = table.children![1]!.children!;
    assert.deepEqual(prices!.children!.map(({ content }) => content), [
      [{ type: "text", text: "$5" }],
      [{ type: "text", text: "$10" }],
    ]);
    assert.deepEqual(formulas!.children!.map(({ content }) => content), [
      [{ type: "inlineMath", latex: "x^2" }],
      [{ type: "text", text: "a<br>b", marks: ["code"] }],
    ]);
    const tree = normalizeTree([table], "human:test");
    assert.deepEqual(shape(roundTrip([table])), shape(tree));
  }
});

test("成对双美元在独立行、段落、列表和引用内保留正确的公式形态", () => {
  const blocks = markdownToInput([
    "\t$$ E=mc^2 $$  ",
    "$$E=mc^2$$ 和 $$x^2$$",
    "字面 \\$\\$y\\$\\$。",
    "",
    "\t- $$E=mc^2$$",
    "",
    "\t  $$x^2$$",
    "",
    "- [x] 已验证",
    "  $$z^2$$",
    "",
    "> $$E=mc^2$$",
  ].join("\n"));
  assert.deepEqual(blocks.map((block) => block.type), ["mathBlock", "paragraph", "bulletList", "taskList", "blockquote"]);
  assert.equal(blocks[0]?.props?.["latex"], "E=mc^2");
  assert.deepEqual(blocks[1]?.content?.flatMap((node) => node.type === "inlineMath" ? [node.latex] : []), ["E=mc^2", "x^2"]);
  assert.match(plain(blocks[1]?.content ?? []), /\$\$y\$\$/);
  const listItem = blocks[2]?.children?.[0];
  assert.deepEqual(listItem?.children?.[0]?.content, [{ type: "inlineMath", latex: "E=mc^2" }]);
  assert.equal(listItem?.children?.[1]?.props?.["latex"], "x^2");
  assert.equal(blocks[3]?.children?.[0]?.children?.[1]?.props?.["latex"], "z^2");
  assert.equal(blocks[4]?.children?.[0]?.props?.["latex"], "E=mc^2");
  const tree = normalizeTree(blocks, "human:test");
  const exported = treeToMarkdown(tree, { blockIds: "none" });
  // 二次导出相同，结构和公式内容均保留。
  assert.equal(treeToMarkdown(normalizeTree(markdownToInput(exported), "human:test"), { blockIds: "none" }), exported);
});

test("R2-HTML 白名单：常见安全内联标签、嵌套、实体解码与独立/行内 <img> 全部正确解析且通过 schema 校验", () => {
  const schema = getSchema();
  const md = [
    '<b>粗1</b> <strong>粗2</strong> <i>斜1</i> <em>斜2</em> <u>下划线</u> <mark data-color="#fef3c7">高亮</mark> <mark style="background-color: yellow">样式高亮</mark> <s>删1</s> <del>删2</del>',
    "",
    '<code>&lt;div&gt; &amp; &quot;hi&quot; &#39;x&#39;</code>',
    "",
    '第一行<br>第二行<br/>第三行<br />第四行',
    "",
    '<b><i>粗斜嵌套</i></b> 与 <a href="https://example.com/guide" title="指南"><strong>Syno</strong></a>',
    "",
    '<img src="https://example.com/logo.png" alt="Logo" title="封面图" />',
    "",
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="像素图" />',
    "",
    '行内图标 <img src="https://example.com/icon.png" alt="图标" /> 说明',
  ].join("\n");

  const { blocks, warnings } = markdownToInputWithReport(md);
  // 只有最后一段行内 <img> 会产生 inline-image 降级提示，不应有 html 警告
  assert.deepEqual(
    warnings.map((w) => w.kind),
    ["inline-image"],
  );

  // 校验整篇可无损投影至 ProseMirror
  validateTree(normalizeTree(blocks, "human:test"), schema);

  // 1. 基础样式标签
  const p0 = blocks[0]!.content!;
  assert.ok(p0.some((n) => n.text === "粗1" && marksOf(n).includes("bold")));
  assert.ok(p0.some((n) => n.text === "粗2" && marksOf(n).includes("bold")));
  assert.ok(p0.some((n) => n.text === "斜1" && marksOf(n).includes("italic")));
  assert.ok(p0.some((n) => n.text === "斜2" && marksOf(n).includes("italic")));
  assert.ok(p0.some((n) => n.text === "下划线" && marksOf(n).includes("underline")));
  assert.ok(p0.some((n) => n.text === "高亮" && marksOf(n).includes("highlight")));
  assert.ok(p0.some((n) => n.text === "样式高亮" && marksOf(n).includes("highlight")));
  assert.ok(p0.some((n) => n.text === "删1" && marksOf(n).includes("strike")));
  assert.ok(p0.some((n) => n.text === "删2" && marksOf(n).includes("strike")));

  // 2. <code> 实体解码
  assert.deepEqual(blocks[1]!.content, [
    { type: "text", text: "<div> & \"hi\" 'x'", marks: ["code"] },
  ]);

  // 3. <br> / <br/> / <br /> → hardBreak
  assert.deepEqual(
    blocks[2]!.content!.map((n) => (n.type === "hardBreak" ? "<br>" : n.text)),
    ["第一行", "<br>", "第二行", "<br>", "第三行", "<br>", "第四行"],
  );

  // 4. 嵌套标签
  const nested = blocks[3]!.content!;
  const boldItalic = nested.find((n) => n.text === "粗斜嵌套");
  assert.deepEqual(marksOf(boldItalic).sort(), ["bold", "italic"]);
  const linkBold = nested.find((n) => n.text === "Syno");
  assert.deepEqual(marksOf(linkBold).sort(), ["bold", "link"]);
  assert.equal(hrefOf(linkBold), "https://example.com/guide");

  // 5. 独立安全 <img>（https 与安全 png base64）解析为 image 块
  assert.equal(blocks[4]!.type, "image");
  assert.deepEqual(blocks[4]!.props, {
    src: "https://example.com/logo.png",
    alt: "Logo",
    title: "封面图",
  });
  assert.equal(blocks[5]!.type, "image");
  assert.equal(blocks[5]!.props?.["src"], "data:image/png;base64,iVBORw0KGgo=");

  // 6. 行内 <img> 安全退化为指向图片的链接
  const inlineImgNode = blocks[6]!.content!.find((n) => n.text === "图标");
  assert.equal(hrefOf(inlineImgNode), "https://example.com/icon.png");
});

test("R2-HTML 安全防护：危险标签与 XSS 协议被拒绝并保留为纯文本，附带汇总 html 警告", () => {
  const schema = getSchema();
  const md = [
    "<script>alert(1)</script>",
    "",
    '<iframe src="https://evil.example"></iframe>',
    "",
    '<svg onload="alert(1)"><circle r="1"/></svg>',
    "",
    '<div onclick="alert(1)">点击</div>',
    "",
    '<a href="javascript:alert(1)">恶意链接</a> 与 <a href="&#106;avascript:alert(2)">编码恶意链接</a>',
    "",
    '<img src="javascript:alert(1)" alt="xss" />',
    "",
    '<img src="data:image/svg+xml,<svg onload=alert(1)>" alt="svg-xss" />',
    "",
    '<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="svg-b64" />',
  ].join("\n");

  const { blocks, warnings } = markdownToInputWithReport(md);
  // 全部应安全降级为 paragraph，不得产生任何 image 块或 link mark
  assert.equal(blocks.every((b) => b.type === "paragraph"), true);
  for (const b of blocks) {
    for (const node of b.content ?? []) {
      assert.equal(marksOf(node).includes("link"), false, `不应存在恶意 link mark: ${JSON.stringify(node)}`);
    }
  }
  const htmlWarning = warnings.find((w) => w.kind === "html");
  assert.ok(htmlWarning, "应记录 html 安全汇总警告");
  assert.ok(htmlWarning.count >= 8, `应汇总全部危险标签计数，实际 ${htmlWarning.count}`);

  // 整篇可安全投影至 ProseMirror
  validateTree(normalizeTree(blocks, "human:test"), schema);
});

test("I-1 / P-7：<sub> 与 <sup> 解析为 subscript/superscript 并无损往返，<abbr> 平滑展开且危险标签仍安全转义", () => {
  const schema = getSchema();
  const md = [
    "水分子 H<sub>2</sub>O 与质能方程 E = mc<sup>2</sup>",
    "",
    '<abbr title="Hyper Text Markup Language">HTML</abbr> 与 <abbr title="Cascading">**CSS**</abbr>',
    "",
    "互斥嵌套 <sub>a<sup>b</sup></sub> 不破坏 schema",
  ].join("\n");

  const { blocks, warnings } = markdownToInputWithReport(md);
  assert.deepEqual(warnings, [], "<sub>/<sup>/<abbr> 不应触发 html 警告");

  const p0 = blocks[0]!.content!;
  assert.ok(p0.some((n) => n.text === "2" && marksOf(n).includes("subscript")));
  assert.ok(p0.some((n) => n.text === "2" && marksOf(n).includes("superscript")));

  const p1 = blocks[1]!.content!;
  assert.equal(plain(p1), "HTML 与 CSS");
  assert.ok(!plain(p1).includes("<abbr"));
  assert.ok(p1.some((n) => n.text === "CSS" && marksOf(n).includes("bold")));

  // 整篇校验通过并支持 treeToMarkdown 往返
  const tree = normalizeTree(blocks, "human:test");
  validateTree(tree, schema);
  const exported = treeToMarkdown(tree, { blockIds: "none" });
  assert.match(exported, /H<sub>2<\/sub>O/);
  assert.match(exported, /mc<sup>2<\/sup>/);
  assert.ok(!exported.includes("<abbr"));

  const reimported = markdownToInput(exported);
  assert.ok(reimported[0]!.content!.some((n) => n.text === "2" && marksOf(n).includes("subscript")));
  assert.ok(reimported[0]!.content!.some((n) => n.text === "2" && marksOf(n).includes("superscript")));

  // 危险标签仍然按纯文本保留并报警
  const xss = markdownToInputWithReport("<script>alert(1)</script> <style>body{}</style>");
  assert.equal(xss.warnings.some((w) => w.kind === "html"), true);
  assert.match(plain(xss.blocks[0]!.content ?? []), /<script>alert\(1\)<\/script>/);
});

test("I-2 / I-3 / B-3：latex/tex 围栏解析为 mathBlock，剥离外层 \\(...\\)/\\[...\\]，且绝不改写 \\_", () => {
  // normalizeMathLatex 单元测试
  assert.equal(normalizeMathLatex("\\(\\sqrt{3x-1}+(1+x)^2\\)"), "\\sqrt{3x-1}+(1+x)^2");
  assert.equal(normalizeMathLatex("  \\[ E = mc^2 \\]  "), "E = mc^2");
  assert.equal(normalizeMathLatex("\\(a\\) + \\(b\\)"), "\\(a\\) + \\(b\\)");
  assert.equal(normalizeMathLatex("f(x) = a\\_b + c\\_d"), "f(x) = a\\_b + c\\_d");

  const md = [
    "```latex",
    "\\(\\frac{a}{b} = c\\)",
    "```",
    "",
    "```tex",
    "\\[x^2 + y^2 = r^2\\]",
    "```",
    "",
    "$$\\(\\sqrt{3x-1}+(1+x)^2\\)$$",
    "",
    "```math",
    "f(x) = a\\_b + c\\_d",
    "```",
    "",
    "行内公式 $$\\(\\alpha + \\beta\\)$$ 与 $a\\_b$",
  ].join("\n");

  const { blocks, warnings } = markdownToInputWithReport(md);
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["mathBlock", "mathBlock", "mathBlock", "mathBlock", "paragraph"],
  );
  assert.equal(blocks[0]!.props?.["latex"], "\\frac{a}{b} = c");
  assert.equal(blocks[1]!.props?.["latex"], "x^2 + y^2 = r^2");
  assert.equal(blocks[2]!.props?.["latex"], "\\sqrt{3x-1}+(1+x)^2");
  // I-3：\_ 必须原样保留
  assert.equal(blocks[3]!.props?.["latex"], "f(x) = a\\_b + c\\_d");

  const inlineNodes = blocks[4]!.content!;
  assert.ok(inlineNodes.some((n) => n.type === "inlineMath" && n.latex === "\\alpha + \\beta"));
  assert.ok(inlineNodes.some((n) => n.type === "inlineMath" && n.latex === "a\\_b"));
});

test("B-4：带链接图片 [![](img)](url \"title\") 与链接 title 解析、编解码往返及导出", () => {
  const schema = getSchema();
  const md = [
    '[![封面](https://img.example/a.png)](https://example.com "示例标题")',
    "",
    '[![图题优先降级](https://img.example/b.png "图片标题")](https://example.com/b)',
    "",
    '<a href="https://example.com/html" title="HTML链接"><img src="https://img.example/c.png" alt="C" /></a>',
    "",
    '[![不安全](https://img.example/d.png)](javascript:alert(1))',
    "",
    '参见 [Syno 官网](https://example.com/site "官网提示") 与 [参考文档][ref1]',
    "",
    '[ref1]: https://example.com/ref "引用提示"',
  ].join("\n");

  const blocks = markdownToInput(md);
  assert.equal(blocks[0]!.type, "image");
  assert.deepEqual(blocks[0]!.props, {
    src: "https://img.example/a.png",
    alt: "封面",
    href: "https://example.com",
    title: "示例标题",
  });
  assert.equal(blocks[1]!.props?.["href"], "https://example.com/b");
  assert.equal(blocks[1]!.props?.["title"], "图片标题");
  assert.equal(blocks[2]!.props?.["href"], "https://example.com/html");
  assert.equal(blocks[2]!.props?.["title"], "HTML链接");
  // javascript: 协议必须被拒
  assert.equal(blocks[3]!.props?.["href"], undefined);

  // 行内链接与引用链接都保留 title
  const para = blocks[4]!.content!;
  const siteLink = para.find((n) => n.text === "Syno 官网");
  const refLink = para.find((n) => n.text === "参考文档");
  assert.deepEqual(siteLink?.marks, [
    { type: "link", attrs: { href: "https://example.com/site", title: "官网提示" } },
  ]);
  assert.deepEqual(refLink?.marks, [
    { type: "link", attrs: { href: "https://example.com/ref", title: "引用提示" } },
  ]);

  // 全链路：BlockTree -> PM -> BlockTree -> treeToMarkdown -> markdownToInput
  const tree = normalizeTree(blocks.slice(0, 1).concat(blocks.slice(4, 5)), "human:test");
  const pmDoc = schema.nodeFromJSON(treeToDoc(tree, schema));
  pmDoc.check();
  const backTree = docToTree(pmDoc, { authorFallback: "human:test" });
  const exported = treeToMarkdown(backTree, { blockIds: "none" });
  assert.match(exported, /^\[!\[封面\]\(https:\/\/img\.example\/a\.png\)\]\(https:\/\/example\.com "示例标题"\)$/m);
  assert.match(exported, /\[Syno 官网\]\(https:\/\/example\.com\/site "官网提示"\)/);
  assert.match(exported, /\[参考文档\]\(https:\/\/example\.com\/ref "引用提示"\)/);

  const reimported = markdownToInput(exported);
  assert.equal(reimported[0]!.props?.["href"], "https://example.com");
  assert.equal(reimported[0]!.props?.["title"], "示例标题");
});

test("B-6：标准 Emoji 短代码转换、边界隔离（代码/转义/链接/公式/未知短代码）与 Mermaid 围栏归一化", () => {
  assert.equal(replaceEmojiShortcodes("Hi :smiley: :star: :+1: :-1: :clock12:"), "Hi 😃 ⭐ 👍 👎 🕛");
  assert.equal(replaceEmojiShortcodes(":fa-star: :editormd-logo: 12:30:00 :toString:"), ":fa-star: :editormd-logo: 12:30:00 :toString:");

  const md = [
    "发布成功 :smiley: :star: :fa-star: :editormd-logo: `:smiley:` \\:smiley: [链接 :rocket:](https://example.com/:star:) $a :x: b$",
    "",
    "```mermaid",
    "graph TD",
    "  A --> B",
    "```",
    "",
    "```mmd",
    "sequenceDiagram",
    "  Alice->>Bob: :smiley:",
    "```",
  ].join("\n");

  const blocks = markdownToInput(md);
  const p = blocks[0]!.content!;
  const joined = plain(p);
  assert.match(joined, /发布成功 😃 ⭐ :fa-star: :editormd-logo:/);
  assert.ok(p.some((n) => n.text === ":smiley:" && marksOf(n).includes("code")), "行内代码中的短代码不得替换");
  assert.ok(joined.includes(":smiley:"), "反斜杠转义 \\:smiley: 应保留字面量");
  const linkNode = p.find((n) => marksOf(n).includes("link"));
  assert.equal(linkNode?.text, "链接 🚀");
  assert.equal(hrefOf(linkNode), "https://example.com/:star:", "URL 中的短代码不得替换");
  assert.ok(p.some((n) => n.type === "inlineMath" && n.latex === "a :x: b"), "数学公式中的短代码不得替换");

  assert.equal(blocks[1]!.type, "codeBlock");
  assert.equal(blocks[1]!.props?.["language"], "mermaid");
  assert.equal(blocks[2]!.type, "codeBlock");
  assert.equal(blocks[2]!.props?.["language"], "mermaid", "mmd 应归一化为 mermaid");
  assert.match(plain(blocks[2]!.content ?? []), /:smiley:/, "代码块内的短代码不得替换");
});


