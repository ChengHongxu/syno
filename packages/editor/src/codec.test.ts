import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { DOMParser as PMDOMParser, DOMSerializer } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { normalizeTree, type BlockTree } from "@syno/blocks";
import { docToTree, treeToDoc, validateTree } from "./codec.js";
import { treeToMarkdown } from "./markdown.js";
import { treeToYDoc, yDocToTree } from "./ydoc.js";
import { getSchema } from "./schema.js";
import { SynoTableCell, SynoTableHeader, isCellSelection } from "./index.js";
import { CALLOUT_NOTION_TONES, CALLOUT_SEMANTIC_TONES, DEFAULT_CALLOUT_ICON } from "./blocks/callout.js";
import { CODE_LANGUAGES, ensureLowlightLoaded, lowlight } from "./blocks/code-block.js";

const schema = getSchema();

function roundtrip(tree: BlockTree): BlockTree {
  const pm = schema.nodeFromJSON(treeToDoc(tree, schema));
  return docToTree(pm, { authorFallback: "human:test" });
}

function byTree(tree: BlockTree) {
  return (id: string) => tree.blocks[id]!;
}

test("典型文档：块树 → PM → 块树，逐块无损", () => {
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 1 }, text: "同知" },
      { type: "paragraph", text: "这是正文，带 " , content: [
        { type: "text", text: "这是正文，带 " },
        { type: "text", text: "粗体", marks: ["bold"] },
        { type: "text", text: " 和 " },
        { type: "text", text: "链接", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
        { type: "text", text: "。" },
      ] },
      { type: "bulletList", children: [
        { type: "listItem", children: [{ type: "paragraph", text: "第一项" }] },
        { type: "listItem", children: [{ type: "paragraph", text: "第二项" }, { type: "paragraph", text: "同一项的第二段" }] },
      ] },
      { type: "orderedList", props: { start: 3 }, children: [
        { type: "listItem", children: [{ type: "paragraph", text: "第三" }] },
      ] },
      { type: "taskList", children: [
        { type: "taskItem", props: { checked: true }, children: [{ type: "paragraph", text: "已完成" }] },
        { type: "taskItem", props: { checked: false }, children: [{ type: "paragraph", text: "未完成" }] },
      ] },
      { type: "blockquote", children: [{ type: "paragraph", text: "引用" }] },
      { type: "codeBlock", props: { language: "ts" }, text: "const x = 1;" },
      { type: "horizontalRule" },
    ],
    "human:cheng",
  );

  const back = roundtrip(tree);
  assert.deepEqual(Object.keys(back.blocks).sort(), Object.keys(tree.blocks).sort(), "块集合应完全一致");
  for (const id of Object.keys(tree.blocks)) {
    const a = tree.blocks[id]!;
    const b = back.blocks[id]!;
    assert.equal(b.type, a.type, `块 ${id} 类型`);
    assert.deepEqual(b.content, a.content, `块 ${id} 内联内容`);
    assert.equal(b.author, a.author, `块 ${id} 作者`);
    // 原生属性（level / start / checked / language）必须保留
    for (const key of ["level", "start", "checked", "language"]) {
      if (a.props[key] !== undefined) assert.equal(b.props[key], a.props[key], `块 ${id} 属性 ${key}`);
    }
  }
  assert.deepEqual(byTree(back)(tree.root[0]!).children, byTree(tree)(tree.root[0]!).children, "根顺序");
});

test("块 ID 稳定：两轮转换后 ID 不变", () => {
  const tree = normalizeTree([{ type: "paragraph", text: "一" }, { type: "paragraph", text: "二" }], "human:cheng");
  const once = roundtrip(tree);
  const twice = roundtrip(once);
  assert.deepEqual(twice.root, tree.root);
  assert.deepEqual(Object.keys(twice.blocks).sort(), Object.keys(tree.blocks).sort());
});

test("没有块 ID 的文档会被补上 ULID，且不改变内容", () => {
  const pm = schema.nodeFromJSON({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "无 id 段落" }] },
      { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "子块" }] }] },
    ],
  });
  let n = 0;
  const tree = docToTree(pm, { generate: () => `TESTID${String(++n).padStart(20, "0")}` });
  assert.equal(Object.keys(tree.blocks).length, 3);
  assert.match(tree.blocks[tree.root[0]!]!.id, /^TESTID/);
  assert.deepEqual(tree.blocks[tree.root[1]!]!.children, [tree.blocks[tree.root[1]!]!.children[0]]);
  assert.equal(tree.blocks[tree.root[1]!]!.children.length, 1);
});

test("未知块类型显式报错，不静默丢数据", () => {
  // 用一个 schema 里确实没有的类型；callout 已经在 M1 补齐，不能再当反例
  const tree = normalizeTree([{ type: "syncedBlock", text: "还没支持" }], "human:cheng");
  assert.throws(() => treeToDoc(tree, schema), /未知的块类型/);
});

test("callout：带色调的容器块可往返", () => {
  const tree = normalizeTree(
    [{ type: "callout", props: { tone: "warn" }, children: [{ type: "paragraph", text: "注意" }] }],
    "human:cheng",
  );
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const back = docToTree(doc);
  const rootId = back.root[0]!;
  assert.equal(back.blocks[rootId]!.type, "callout");
  assert.equal(back.blocks[rootId]!.props["tone"], "warn");
  assert.equal(back.blocks[back.blocks[rootId]!.children[0]!]!.content[0]!.text, "注意");
});

test("image：无子块的原子节点，src 存在 props 里", () => {
  const tree = normalizeTree(
    [{ type: "image", props: { src: "https://example.com/a.png", alt: "图" } }],
    "human:cheng",
  );
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const back = docToTree(doc);
  const id = back.root[0]!;
  assert.equal(back.blocks[id]!.type, "image");
  assert.equal(back.blocks[id]!.props["src"], "https://example.com/a.png");
  assert.equal(back.blocks[id]!.children.length, 0);
});

test("table：表格结构按行/单元格还原", () => {
  const cell = (text: string) => ({ type: "tableCell", children: [{ type: "paragraph", text }] });
  const tree = normalizeTree(
    [
      {
        type: "table",
        children: [
          { type: "tableRow", children: [cell("甲"), cell("乙")] },
          { type: "tableRow", children: [cell("丙"), cell("丁")] },
        ],
      },
    ],
    "human:cheng",
  );
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const table = doc.child(0);
  assert.equal(table.type.name, "table");
  assert.equal(table.childCount, 2);
  assert.equal(table.child(0).childCount, 2);

  const back = docToTree(doc);
  const tableId = back.root[0]!;
  assert.equal(back.blocks[tableId]!.children.length, 2);
  assert.equal(back.blocks[back.blocks[tableId]!.children[0]!]!.type, "tableRow");
});

test("容器块带内联内容 → 报错（结构不合法）", () => {
  const tree = normalizeTree(
    [{ type: "blockquote", text: "不该有文字", children: [{ type: "paragraph", text: "子" }] }],
    "human:cheng",
  );
  assert.throws(() => treeToDoc(tree, schema), /不能有内联内容/);
});

test("空段落是合法块：不报「缺少内容」", () => {
  const tree = normalizeTree([{ type: "paragraph", content: [] }], "human:cheng");
  const back = roundtrip(tree);
  const block = back.blocks[back.root[0]!]!;
  assert.equal(block.type, "paragraph");
  assert.deepEqual(block.content, []);
});

test("空文档 → 一个空段落，可再次往返", () => {
  const empty: BlockTree = { version: 1, root: [], blocks: {} };
  const pm = schema.nodeFromJSON(treeToDoc(empty, schema));
  const back = docToTree(pm);
  assert.equal(Object.keys(back.blocks).length, 1);
  assert.equal(back.blocks[back.root[0]!]!.type, "paragraph");
});

test("硬换行与软换行都不丢", () => {
  const tree = normalizeTree(
    [{ type: "paragraph", content: [{ type: "text", text: "上" }, { type: "hardBreak" }, { type: "text", text: "下" }] }],
    "human:cheng",
  );
  const back = roundtrip(tree);
  const block = back.blocks[back.root[0]!]!;
  assert.deepEqual(block.content.map((n) => n.type), ["text", "hardBreak", "text"]);
});

/* ------------------- N2-A：Toggle / Callout / Marks / Image / CodeBlock ------------------- */

test("toggle：旧数据 props.summary 迁移到 toggleTitle 并无损往返，不给 toggleTitle 分配独立块", () => {
  const tree = normalizeTree(
    [
      {
        type: "toggle",
        props: { summary: "旧版折叠标题", open: false },
        children: [{ type: "paragraph", text: "折叠正文" }],
      },
    ],
    "human:cheng",
  );
  const pmJson = treeToDoc(tree, schema);
  const pmDoc = schema.nodeFromJSON(pmJson);
  pmDoc.check();

  const togglePM = pmDoc.child(0);
  assert.equal(togglePM.type.name, "toggle");
  assert.equal(togglePM.attrs["open"], false);
  assert.equal(togglePM.child(0).type.name, "toggleTitle");
  assert.equal(togglePM.child(0).textContent, "旧版折叠标题");
  assert.equal(togglePM.child(1).type.name, "paragraph");

  const back = docToTree(pmDoc, { authorFallback: "human:test" });
  assert.equal(Object.keys(back.blocks).length, 2, "只包含 toggle 与正文段落，不含 toggleTitle");
  const toggleId = back.root[0]!;
  const toggleBlock = back.blocks[toggleId]!;
  assert.equal(toggleBlock.type, "toggle");
  assert.equal(toggleBlock.props["summary"], "旧版折叠标题");
  assert.equal(toggleBlock.props["open"], false);
  assert.equal(toggleBlock.props["summaryContent"], undefined, "纯文本标题不写冗余 summaryContent");
  assert.equal(toggleBlock.children.length, 1);
  assert.equal(back.blocks[toggleBlock.children[0]!]!.content[0]!.text, "折叠正文");
});

test("toggle：富文本标题（含 marks）经 summaryContent 无损往返，清空标题不残留旧 summary", () => {
  const tree = normalizeTree(
    [
      {
        type: "toggle",
        props: {
          summary: "重点说明",
          summaryContent: [
            { type: "text", text: "重点", marks: ["bold"] },
            { type: "text", text: "说明", marks: [{ type: "highlight", attrs: { color: "#fef3c7" } }] },
          ],
          open: true,
        },
        children: [{ type: "paragraph", text: "详细内容" }],
      },
    ],
    "human:cheng",
  );

  const back = roundtrip(tree);
  const toggleBlock = back.blocks[back.root[0]!]!;
  assert.equal(toggleBlock.props["summary"], "重点说明");
  assert.deepEqual(toggleBlock.props["summaryContent"], [
    { type: "text", text: "重点", marks: ["bold"] },
    { type: "text", text: "说明", marks: [{ type: "highlight", attrs: { color: "#fef3c7" } }] },
  ]);

  // 模拟清空 toggleTitle 后回写，不应复活旧 summary / summaryContent
  const pmDoc = schema.nodeFromJSON(treeToDoc(back, schema));
  const toggleNode = pmDoc.child(0);
  const clearedToggle = toggleNode.type.create(toggleNode.attrs, [
    schema.nodes["toggleTitle"]!.create(),
    toggleNode.child(1),
  ]);
  const clearedDoc = schema.nodes["doc"]!.create(null, [clearedToggle]);
  const afterClear = docToTree(clearedDoc);
  const clearedBlock = afterClear.blocks[afterClear.root[0]!]!;
  assert.equal(clearedBlock.props["summary"], "");
  assert.equal(clearedBlock.props["summaryContent"], undefined);
});

test("toggle：旧数据若无子块自动补空段落，不崩溃", () => {
  const tree = normalizeTree(
    [{ type: "toggle", props: { summary: "空正文折叠", open: true }, children: [] }],
    "human:cheng",
  );
  assert.doesNotThrow(() => validateTree(tree, schema));
  const back = roundtrip(tree);
  const toggleBlock = back.blocks[back.root[0]!]!;
  assert.equal(toggleBlock.props["summary"], "空正文折叠");
  assert.equal(toggleBlock.children.length, 1);
  assert.equal(back.blocks[toggleBlock.children[0]!]!.type, "paragraph");
});

test("callout：支持自定义 icon、全部语义色调与 Notion 色调，并兼容旧 emoji 字段", () => {
  for (const tone of [...CALLOUT_SEMANTIC_TONES, ...CALLOUT_NOTION_TONES]) {
    const tree = normalizeTree(
      [{ type: "callout", props: { tone, icon: "🚀" }, children: [{ type: "paragraph", text: tone }] }],
      "human:cheng",
    );
    const back = roundtrip(tree);
    const block = back.blocks[back.root[0]!]!;
    assert.equal(block.props["tone"], tone);
    assert.equal(block.props["icon"], "🚀");
  }

  // 未显式传 icon 时默认 💡
  const defaultCallout = roundtrip(
    normalizeTree(
      [{ type: "callout", props: { tone: "tip" }, children: [{ type: "paragraph", text: "提示" }] }],
      "human:cheng",
    ),
  );
  assert.equal(defaultCallout.blocks[defaultCallout.root[0]!]!.props["icon"], DEFAULT_CALLOUT_ICON);

  // 旧数据使用 props.emoji 时平滑映射到 icon
  const legacyEmoji = roundtrip(
    normalizeTree(
      [{ type: "callout", props: { tone: "info", emoji: "📌" }, children: [{ type: "paragraph", text: "旧数据" }] }],
      "human:cheng",
    ),
  );
  assert.equal(legacyEmoji.blocks[legacyEmoji.root[0]!]!.props["icon"], "📌");
});

test("marks：underline / textStyle(color) / highlight(color & 无色) 完整往返", () => {
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "下划线", marks: ["underline"] },
          { type: "text", text: "红字", marks: [{ type: "textStyle", attrs: { color: "#e03e3e" } }] },
          { type: "text", text: "黄底", marks: [{ type: "highlight", attrs: { color: "#fef3c7" } }] },
          { type: "text", text: "默认高亮", marks: ["highlight"] },
          {
            type: "text",
            text: "复合",
            marks: [
              "bold",
              "underline",
              { type: "textStyle", attrs: { color: "#2563eb" } },
              { type: "highlight", attrs: { color: "#dbeafe" } },
            ],
          },
        ],
      },
    ],
    "human:cheng",
  );
  const back = roundtrip(tree);
  const content = back.blocks[back.root[0]!]!.content;
  assert.deepEqual(content.slice(0, 4), tree.blocks[tree.root[0]!]!.content.slice(0, 4));
  // ProseMirror 会按 schema 优先级重排多个叠加 mark（textStyle 排在 bold 之前），
  // 校验所有 mark 与属性全部无损，且二次往返完全幂等
  const combinedMarks = content[4]!.marks ?? [];
  assert.equal(combinedMarks.length, 4);
  assert.ok(combinedMarks.includes("bold"));
  assert.ok(combinedMarks.includes("underline"));
  assert.deepEqual(
    combinedMarks.find((m) => typeof m !== "string" && m.type === "textStyle"),
    { type: "textStyle", attrs: { color: "#2563eb" } },
  );
  assert.deepEqual(
    combinedMarks.find((m) => typeof m !== "string" && m.type === "highlight"),
    { type: "highlight", attrs: { color: "#dbeafe" } },
  );
  const twice = roundtrip(back);
  assert.deepEqual(twice.blocks[twice.root[0]!]!.content, content);
});

test("image：width / align / caption 往返，且清空为 null 时同步移除旧属性", () => {
  const tree = normalizeTree(
    [
      {
        type: "image",
        props: {
          src: "https://example.com/pic.png",
          alt: "架构图",
          width: 75,
          align: "left",
          caption: "系统整体架构",
        },
      },
    ],
    "human:cheng",
  );
  const back = roundtrip(tree);
  const block = back.blocks[back.root[0]!]!;
  assert.equal(block.props["src"], "https://example.com/pic.png");
  assert.equal(block.props["alt"], "架构图");
  assert.equal(block.props["width"], 75);
  assert.equal(block.props["align"], "left");
  assert.equal(block.props["caption"], "系统整体架构");

  // 清空 width / caption 后回写不应残留旧值
  const pmDoc = schema.nodeFromJSON(treeToDoc(back, schema));
  const img = pmDoc.child(0);
  const clearedImg = img.type.create({ ...img.attrs, width: null, caption: null, align: "right" });
  const afterClear = docToTree(schema.nodes["doc"]!.create(null, [clearedImg]));
  const clearedBlock = afterClear.blocks[afterClear.root[0]!]!;
  assert.equal(clearedBlock.props["width"], undefined);
  assert.equal(clearedBlock.props["caption"], undefined);
  assert.equal(clearedBlock.props["align"], "right");
});

test("codeBlock：language 与 wrap 持久化往返，且 lowlight common 语言集与 CODE_LANGUAGES 一致", async () => {
  const tree = normalizeTree(
    [
      { type: "codeBlock", props: { language: "typescript", wrap: true }, text: "const x: number = 1;" },
      { type: "codeBlock", props: { language: "python" }, text: "print(1)" },
    ],
    "human:cheng",
  );
  const back = roundtrip(tree);
  const first = back.blocks[back.root[0]!]!;
  const second = back.blocks[back.root[1]!]!;
  assert.equal(first.props["language"], "typescript");
  assert.equal(first.props["wrap"], true);
  assert.equal(second.props["language"], "python");
  assert.equal(second.props["wrap"], false);

  await ensureLowlightLoaded();
  for (const lang of CODE_LANGUAGES) {
    if (!lang.value) continue;
    assert.ok(lowlight.registered(lang.value), `lowlight 应已注册语言 ${lang.value}`);
  }
  const highlighted = lowlight.highlight("typescript", "const x: number = 1;");
  assert.ok(highlighted.children.length > 0);
});

test("toc：目录块编解码、validateTree 与块 ID 稳定往返，不允许带内容或子块", () => {
  const tree = normalizeTree(
    [
      { type: "toc" },
      { type: "heading", props: { level: 1 }, text: "一、总览" },
      { type: "paragraph", text: "正文" },
    ],
    "human:cheng",
  );
  validateTree(tree, schema);
  const back = roundtrip(tree);
  const tocId = tree.root[0]!;
  assert.deepEqual(back.root, tree.root);
  assert.equal(back.blocks[tocId]!.type, "toc");
  assert.deepEqual(back.blocks[tocId]!.content, []);
  assert.deepEqual(back.blocks[tocId]!.children, []);
  assert.deepEqual(back.blocks[tocId]!.props, {});

  // toc 块不允许含正文或子块
  const badContent = normalizeTree([{ type: "toc", text: "非法文字" }], "human:cheng");
  assert.throws(() => validateTree(badContent, schema), /空块 toc 不能有内容/);
  const badChild = normalizeTree(
    [{ type: "toc", children: [{ type: "paragraph", text: "子块" }] }],
    "human:cheng",
  );
  assert.throws(() => validateTree(badChild, schema), /空块 toc 不能有内容/);
});

test("inlineDatabase：内联数据库块 BlockTree ⇄ ProseMirror 无损往返与校验", () => {
  const viewConfig = {
    filters: [{ field: "status", op: "neq", value: "已完成" }],
    sorts: [{ field: "priority", dir: "asc" }],
    groupBy: "owner",
  };
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 2 }, text: "项目追踪" },
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JDB000000000000000000001",
          viewType: "kanban",
          linked: true,
          viewConfig,
        },
      },
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JDB000000000000000000002",
        },
      },
    ],
    "human:cheng",
  );

  validateTree(tree, schema);
  const back = roundtrip(tree);
  assert.deepEqual(back.root, tree.root);

  const first = back.blocks[tree.root[1]!]!;
  assert.equal(first.type, "inlineDatabase");
  assert.equal(first.props["collectionId"], "01JDB000000000000000000001");
  assert.equal(first.props["viewType"], "kanban");
  assert.equal(first.props["linked"], true);
  assert.deepEqual(first.props["viewConfig"], viewConfig);
  assert.deepEqual(first.content, []);
  assert.deepEqual(first.children, []);

  const second = back.blocks[tree.root[2]!]!;
  assert.equal(second.type, "inlineDatabase");
  assert.equal(second.props["collectionId"], "01JDB000000000000000000002");
  assert.equal(second.props["viewType"], "table");
  assert.equal(second.props["linked"], false);
  assert.equal("viewConfig" in second.props, false);

  // 非法内联内容、子块或非法 viewType 应被拒绝
  const badContent = normalizeTree(
    [{ type: "inlineDatabase", props: { collectionId: "01JDB1" }, text: "非法正文" }],
    "human:cheng",
  );
  assert.throws(() => validateTree(badContent, schema), /不能有内联内容/);

  const badChildren = normalizeTree(
    [
      {
        type: "inlineDatabase",
        props: { collectionId: "01JDB1" },
        children: [{ type: "paragraph", text: "子块" }],
      },
    ],
    "human:cheng",
  );
  assert.throws(() => validateTree(badChildren, schema), /不能有子块/);

  // renderHTML 属性检查：div[data-type="inline-database"] 携带 data-collection-id / data-view-type / data-linked / data-view-config
  const pmDoc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const pmInlineDb = pmDoc.child(1);
  const toDOM = pmInlineDb.type.spec.toDOM!(pmInlineDb) as unknown as [string, Record<string, unknown>];
  assert.equal(toDOM[0], "div");
  assert.equal(toDOM[1]["data-type"], "inline-database");
  assert.equal(toDOM[1]["data-collection-id"], "01JDB000000000000000000001");
  assert.equal(toDOM[1]["data-view-type"], "kanban");
  assert.equal(toDOM[1]["data-linked"], "true");
  assert.deepEqual(JSON.parse(String(toDOM[1]["data-view-config"])), viewConfig);
});

test("N6-A 块与评论标记：columnList/column/mathBlock/inlineMath/bookmark/fileBlock/subpage/toggle(level)/comment 无损往返", () => {
  const tree = normalizeTree(
    [
      {
        type: "toggle",
        props: { summary: "一级折叠标题", open: false, level: 1 },
        children: [{ type: "paragraph", text: "折叠段落" }],
      },
      {
        type: "columnList",
        children: [
          {
            type: "column",
            props: { width: 0.35 },
            children: [{ type: "paragraph", text: "第一栏" }],
          },
          {
            type: "column",
            props: { width: 0.65 },
            children: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "质量公式 " },
                  { type: "inlineMath", latex: "E=mc^2" },
                  { type: "text", text: " 需复核", marks: [{ type: "comment", attrs: { commentId: "01JCMT00000000000000000099" } }] },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "mathBlock",
        props: { latex: "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}" },
      },
      {
        type: "bookmark",
        props: {
          url: "https://example.org/docs",
          title: "示例书签",
          description: "书签描述",
          favicon: "https://example.org/fav.ico",
          image: "https://example.org/cover.png",
        },
      },
      {
        type: "fileBlock",
        props: {
          fileId: "01JFILE0000000000000000099",
          name: "architecture.pdf",
          size: 123456,
          mimeType: "application/pdf",
          caption: "架构白皮书",
        },
      },
      {
        type: "subpage",
        props: {
          nodeId: "01JSUB00000000000000000099",
          title: "设计子页",
          icon: "📐",
        },
      },
    ],
    "human:cheng",
  );

  validateTree(tree, schema);
  const back = roundtrip(tree);
  assert.deepEqual(back.root, tree.root);

  const [toggleId, colListId, mathId, bmId, fileId, subId] = tree.root;
  assert.equal(back.blocks[toggleId!]!.props["level"], 1);
  assert.equal(back.blocks[toggleId!]!.props["open"], false);

  const colList = back.blocks[colListId!]!;
  assert.equal(colList.type, "columnList");
  assert.equal(colList.children.length, 2);
  const col0 = back.blocks[colList.children[0]!]!;
  const col1 = back.blocks[colList.children[1]!]!;
  assert.equal(col0.props["width"], 0.35);
  assert.equal(col1.props["width"], 0.65);

  const col1Para = back.blocks[col1.children[0]!]!;
  assert.deepEqual(col1Para.content[1], { type: "inlineMath", latex: "E=mc^2" });
  assert.deepEqual(col1Para.content[2], {
    type: "text",
    text: " 需复核",
    marks: [{ type: "comment", attrs: { commentId: "01JCMT00000000000000000099" } }],
  });

  assert.equal(back.blocks[mathId!]!.props["latex"], "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}");
  assert.equal(back.blocks[bmId!]!.props["url"], "https://example.org/docs");
  assert.equal(back.blocks[bmId!]!.props["title"], "示例书签");
  assert.equal(back.blocks[bmId!]!.props["description"], "书签描述");
  assert.equal(back.blocks[bmId!]!.props["favicon"], "https://example.org/fav.ico");
  assert.equal(back.blocks[bmId!]!.props["image"], "https://example.org/cover.png");

  assert.equal(back.blocks[fileId!]!.props["fileId"], "01JFILE0000000000000000099");
  assert.equal(back.blocks[fileId!]!.props["name"], "architecture.pdf");
  assert.equal(back.blocks[fileId!]!.props["size"], 123456);
  assert.equal(back.blocks[fileId!]!.props["mimeType"], "application/pdf");
  assert.equal(back.blocks[fileId!]!.props["caption"], "架构白皮书");

  assert.equal(back.blocks[subId!]!.props["nodeId"], "01JSUB00000000000000000099");
  assert.equal(back.blocks[subId!]!.props["title"], "设计子页");
  assert.equal(back.blocks[subId!]!.props["icon"], "📐");

  // comment mark 渲染 DOM 属性检查
  const commentMark = schema.marks["comment"]!.create({ commentId: "01JCMT00000000000000000099" });
  const markDom = commentMark.type.spec.toDOM!(commentMark, true) as unknown as [string, Record<string, unknown>, number];
  assert.equal(markDom[0], "span");
  assert.equal(markDom[1]["data-comment-id"], "01JCMT00000000000000000099");
  assert.equal(markDom[1]["class"], "syno-comment-mark");

  // 原子块不允许带子块或内联内容
  const badBookmark = normalizeTree(
    [{ type: "bookmark", props: { url: "https://a.com" }, children: [{ type: "paragraph", text: "非法" }] }],
    "human:cheng",
  );
  assert.throws(() => validateTree(badBookmark, schema), /不能有子块/);

  const badColumnList = normalizeTree(
    [{ type: "columnList", children: [{ type: "paragraph", text: "不能直接放段落" }] }],
    "human:cheng",
  );
  assert.throws(() => validateTree(badColumnList, schema));
});

test("B-4 / I-1 / B-6：image(href/title)、link(title)、subscript/superscript 与 Mermaid 语言清单往返", async () => {
  const tree = normalizeTree(
    [
      {
        type: "image",
        props: {
          src: "https://example.com/diagram.png",
          alt: "示意图",
          href: "https://example.com/full",
          title: "点击查看大图",
        },
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "H" },
          { type: "text", text: "2", marks: ["subscript"] },
          { type: "text", text: "O 与 x" },
          { type: "text", text: "2", marks: ["superscript"] },
          { type: "text", text: " " },
          {
            type: "text",
            text: "文档",
            marks: [{ type: "link", attrs: { href: "https://example.com/docs", title: "官方文档" } }],
          },
        ],
      },
      {
        type: "codeBlock",
        props: { language: "mermaid" },
        text: "graph LR\n  A --> B",
      },
    ],
    "human:cheng",
  );

  validateTree(tree, schema);
  const back = roundtrip(tree);

  const img = back.blocks[tree.root[0]!]!;
  assert.equal(img.props["href"], "https://example.com/full");
  assert.equal(img.props["title"], "点击查看大图");

  // 清空 href / title 后回写同步移除
  const pmDoc = schema.nodeFromJSON(treeToDoc(back, schema));
  const pmImg = pmDoc.child(0);
  const clearedImg = pmImg.type.create({ ...pmImg.attrs, href: null, title: null });
  const afterClear = docToTree(schema.nodes["doc"]!.create(null, [clearedImg]));
  assert.equal(afterClear.blocks[afterClear.root[0]!]!.props["href"], undefined);
  assert.equal(afterClear.blocks[afterClear.root[0]!]!.props["title"], undefined);

  // subscript / superscript / link title 无损保留
  const para = back.blocks[tree.root[1]!]!;
  assert.deepEqual(para.content[1], { type: "text", text: "2", marks: ["subscript"] });
  assert.deepEqual(para.content[3], { type: "text", text: "2", marks: ["superscript"] });
  assert.deepEqual(para.content[5], {
    type: "text",
    text: "文档",
    marks: [{ type: "link", attrs: { href: "https://example.com/docs", title: "官方文档" } }],
  });

  // Mermaid 在 CODE_LANGUAGES 且 lowlight 已注册
  const mermaidOpt = CODE_LANGUAGES.find((l) => l.value === "mermaid");
  assert.ok(mermaidOpt);
  assert.equal(mermaidOpt.label, "Mermaid");
  assert.ok(mermaidOpt.aliases?.includes("mmd"));
  await ensureLowlightLoaded();
  assert.equal(lowlight.registered("mermaid"), true);
  assert.equal(lowlight.registered("mmd"), true);
});

test("table：tableHeader / tableCell 保留 colspan / rowspan / colwidth / align / backgroundColor 往返并合并 style", () => {
  assert.equal(SynoTableCell.name, "tableCell");
  assert.equal(SynoTableHeader.name, "tableHeader");

  const tree = normalizeTree(
    [
      {
        type: "table",
        children: [
          {
            type: "tableRow",
            children: [
              {
                type: "tableHeader",
                props: {
                  colspan: 2,
                  rowspan: 2,
                  colwidth: [180, 180],
                  align: "center",
                  backgroundColor: "var(--notion-bg-blue)",
                },
                children: [{ type: "paragraph", text: "合并居中蓝底表头" }],
              },
              {
                type: "tableHeader",
                props: {
                  align: "right",
                  backgroundColor: "#f1f1ef",
                },
                children: [{ type: "paragraph", text: "右对齐表头" }],
              },
            ],
          },
          {
            type: "tableRow",
            children: [
              {
                type: "tableCell",
                props: {
                  align: "left",
                  backgroundColor: "rgba(35, 131, 226, 0.14)",
                },
                children: [{ type: "paragraph", text: "第二行第三列" }],
              },
            ],
          },
          {
            type: "tableRow",
            children: [
              {
                type: "tableCell",
                props: {
                  colspan: 2,
                  rowspan: 2,
                  colwidth: [160, 200],
                  align: "center",
                  backgroundColor: "var(--notion-bg-blue)",
                },
                children: [{ type: "paragraph", text: "合并居中蓝底数据格" }],
              },
              {
                type: "tableCell",
                children: [{ type: "paragraph", text: "普通数据格" }],
              },
            ],
          },
          {
            type: "tableRow",
            children: [
              {
                type: "tableCell",
                props: { backgroundColor: "transparent" },
                children: [{ type: "paragraph", text: "末行" }],
              },
            ],
          },
        ],
      },
    ],
    "human:cheng",
  );

  // validateTree 通过
  validateTree(tree, schema);

  // blocksToPM (treeToDoc) ⇄ pmToBlocks (docToTree) 无损往返
  const pmDoc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const back = docToTree(pmDoc, { authorFallback: "human:test" });

  const tableId = tree.root[0]!;
  const rowIds = back.blocks[tableId]!.children;
  const headerId = back.blocks[rowIds[0]!]!.children[0]!;
  const dataCellId = back.blocks[rowIds[2]!]!.children[0]!;
  const plainCellId = back.blocks[rowIds[2]!]!.children[1]!;

  const headerBlock = back.blocks[headerId]!;
  assert.equal(headerBlock.type, "tableHeader");
  assert.equal(headerBlock.props["colspan"], 2);
  assert.equal(headerBlock.props["rowspan"], 2);
  assert.deepEqual(headerBlock.props["colwidth"], [180, 180]);
  assert.equal(headerBlock.props["align"], "center");
  assert.equal(headerBlock.props["backgroundColor"], "var(--notion-bg-blue)");

  const dataCellBlock = back.blocks[dataCellId]!;
  assert.equal(dataCellBlock.type, "tableCell");
  assert.equal(dataCellBlock.props["colspan"], 2);
  assert.equal(dataCellBlock.props["rowspan"], 2);
  assert.deepEqual(dataCellBlock.props["colwidth"], [160, 200]);
  assert.equal(dataCellBlock.props["align"], "center");
  assert.equal(dataCellBlock.props["backgroundColor"], "var(--notion-bg-blue)");

  // 清空 backgroundColor / align 后回写同步移除
  const clearedDoc = schema.nodeFromJSON(treeToDoc(back, schema));
  const tableNode = clearedDoc.child(0);
  const row2 = tableNode.child(2);
  const cell0 = row2.child(0);
  const clearedCell = cell0.type.create({ ...cell0.attrs, align: null, backgroundColor: null }, cell0.content);
  const updatedRow2 = row2.type.create(row2.attrs, [clearedCell, row2.child(1)]);
  const updatedTable = tableNode.type.create(tableNode.attrs, [
    tableNode.child(0),
    tableNode.child(1),
    updatedRow2,
    tableNode.child(3),
  ]);
  const afterClear = docToTree(schema.nodes["doc"]!.create(null, [updatedTable]), { authorFallback: "human:test" });
  assert.equal(afterClear.blocks[dataCellId]!.props["align"], undefined);
  assert.equal(afterClear.blocks[dataCellId]!.props["backgroundColor"], undefined);

  // HTML 序列化同时保留 text-align: center 与 background-color: var(--notion-bg-blue)
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const container = dom.window.document.createElement("div");
  const fragment = DOMSerializer.fromSchema(schema).serializeFragment(pmDoc.content, {
    document: dom.window.document,
  });
  container.appendChild(fragment);

  const th = container.querySelector("th")!;
  assert.equal(th.getAttribute("colspan"), "2");
  assert.equal(th.getAttribute("rowspan"), "2");
  assert.equal(th.getAttribute("data-bg-color"), "var(--notion-bg-blue)");
  const thStyle = th.getAttribute("style") ?? "";
  assert.ok(thStyle.includes("text-align: center"), `th style 应包含 text-align: center，实际为: ${thStyle}`);
  assert.ok(
    thStyle.includes("background-color: var(--notion-bg-blue)"),
    `th style 应包含 background-color: var(--notion-bg-blue)，实际为: ${thStyle}`,
  );

  const tds = container.querySelectorAll("td");
  const mergedTd = tds[1]!;
  assert.equal(mergedTd.getAttribute("colspan"), "2");
  assert.equal(mergedTd.getAttribute("rowspan"), "2");
  assert.equal(mergedTd.getAttribute("data-bg-color"), "var(--notion-bg-blue)");
  const tdStyle = mergedTd.getAttribute("style") ?? "";
  assert.ok(tdStyle.includes("text-align: center"), `td style 应包含 text-align: center，实际为: ${tdStyle}`);
  assert.ok(
    tdStyle.includes("background-color: var(--notion-bg-blue)"),
    `td style 应包含 background-color: var(--notion-bg-blue)，实际为: ${tdStyle}`,
  );

  // 默认 colspan=1 / rowspan=1 单元格不输出冗余 span 属性
  const plainTd = tds[2]!;
  assert.equal(plainTd.getAttribute("colspan"), null);
  assert.equal(plainTd.getAttribute("rowspan"), null);
  assert.equal(back.blocks[plainCellId]!.props["backgroundColor"], undefined);

  // HTML -> PM DOMParser 往返解析保持 align 与 backgroundColor
  const parsedDoc = PMDOMParser.fromSchema(schema).parse(container);
  const parsedTh = parsedDoc.child(0).child(0).child(0);
  const parsedTd = parsedDoc.child(0).child(2).child(0);
  assert.equal(parsedTh.type.name, "tableHeader");
  assert.equal(parsedTh.attrs["colspan"], 2);
  assert.equal(parsedTh.attrs["rowspan"], 2);
  assert.equal(parsedTh.attrs["align"], "center");
  assert.equal(parsedTh.attrs["backgroundColor"], "var(--notion-bg-blue)");
  assert.equal(parsedTd.type.name, "tableCell");
  assert.equal(parsedTd.attrs["colspan"], 2);
  assert.equal(parsedTd.attrs["rowspan"], 2);
  assert.equal(parsedTd.attrs["align"], "center");
  assert.equal(parsedTd.attrs["backgroundColor"], "var(--notion-bg-blue)");
});

test("SynoTableCell / SynoTableHeader：拒绝不安全的 backgroundColor（renderHTML 与 parseHTML）", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const serializer = DOMSerializer.fromSchema(schema);
  const parser = PMDOMParser.fromSchema(schema);
  const unsafeValues = [
    "url(javascript:alert(1))",
    "expression(alert(1))",
    "red; background-image: url(https://evil.example/x)",
    "var(--ok); color: red",
    "javascript:alert(1)",
  ];

  for (const unsafe of unsafeValues) {
    for (const nodeName of ["tableCell", "tableHeader"] as const) {
      const cellNode = schema.nodes[nodeName]!.create(
        { backgroundColor: unsafe, align: "center" },
        [schema.nodes["paragraph"]!.create(null, schema.text("危险值"))],
      );
      const tableNode = schema.nodes["table"]!.create(null, [
        schema.nodes["tableRow"]!.create(null, [cellNode]),
      ]);
      const container = dom.window.document.createElement("div");
      container.appendChild(
        serializer.serializeNode(tableNode, { document: dom.window.document }),
      );
      const el = container.querySelector(nodeName === "tableHeader" ? "th" : "td")!;
      assert.equal(el.getAttribute("data-bg-color"), null, `${nodeName} 不应输出不安全 data-bg-color: ${unsafe}`);
      const style = el.getAttribute("style") ?? "";
      assert.ok(style.includes("text-align: center"), `${nodeName} 应保留合法 text-align`);
      assert.ok(!style.includes("background-color"), `${nodeName} 不应输出不安全 background-color: ${unsafe}`);
      assert.ok(!style.includes("javascript"), `${nodeName} style 不应包含 javascript`);
      assert.ok(!style.includes("expression"), `${nodeName} style 不应包含 expression`);
    }

    // parseHTML 拒绝不安全 data-bg-color 与 style
    const htmlContainer = dom.window.document.createElement("div");
    htmlContainer.innerHTML = `<table><tbody><tr><td data-bg-color="${unsafe}" style="background-color: ${unsafe};"><p>cell</p></td><th data-bg-color="${unsafe}"><p>head</p></th></tr></tbody></table>`;
    const parsed = parser.parse(htmlContainer);
    const parsedRow = parsed.child(0).child(0);
    assert.equal(
      parsedRow.child(0).attrs["backgroundColor"],
      null,
      `parseHTML tableCell 应拒绝不安全值: ${unsafe}`,
    );
    assert.equal(
      parsedRow.child(1).attrs["backgroundColor"],
      null,
      `parseHTML tableHeader 应拒绝不安全值: ${unsafe}`,
    );
  }
});

test("isCellSelection：准确区分 ProseMirror CellSelection 与 TextSelection", () => {
  const p = (text: string) => schema.nodes["paragraph"]!.create(null, schema.text(text));
  const cell = (text: string) => schema.nodes["tableCell"]!.create(null, [p(text)]);
  const doc = schema.nodes["doc"]!.create(null, [
    schema.nodes["table"]!.create(null, [
      schema.nodes["tableRow"]!.create(null, [cell("A1"), cell("B1")]),
      schema.nodes["tableRow"]!.create(null, [cell("A2"), cell("B2")]),
    ]),
  ]);

  const cellPositions: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "tableCell") cellPositions.push(pos);
    return true;
  });
  assert.equal(cellPositions.length, 4);

  const state = EditorState.create({ doc });
  const textSel = TextSelection.create(state.doc, cellPositions[0]! + 2);
  const cellSel = CellSelection.create(state.doc, cellPositions[0]!, cellPositions[3]!);

  assert.equal(isCellSelection(cellSel), true);
  assert.equal(isCellSelection(textSel), false);
  assert.equal(isCellSelection(null), false);
  assert.equal(isCellSelection(undefined), false);
  assert.equal(isCellSelection({}), false);
  assert.equal(isCellSelection("cell"), false);
});

test("SynoMention：BlockTree ⇄ PM ⇄ Y.Doc 无损往返且导出为标准页面链接", () => {
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "查看 " },
          { type: "mention", id: "01JMNT00000000000000000009", label: "设计规范" },
          { type: "text", text: " 详情" },
        ],
      },
    ],
    "human:test",
  );
  validateTree(tree, schema);
  const back = roundtrip(tree);
  assert.deepEqual(back, tree);

  const ydoc = treeToYDoc(tree, schema);
  const fromY = yDocToTree(ydoc, schema, { authorFallback: "human:test" });
  assert.deepEqual(fromY, tree);

  const md = treeToMarkdown(tree);
  assert.ok(md.includes("[@设计规范](/p/01JMNT00000000000000000009)"));
});

test("BlockProvenance：BlockTree ⇄ PM ⇄ Y.Doc 往返不丢来源且不污染 props", () => {
  const tree = normalizeTree(
    [
      {
        id: "PROV_P1",
        type: "paragraph",
        text: "Agent 补充的结论段落",
        author: "agent:bot",
        provenance: {
          source: "mcp:claude-code",
          tool: "node_patchBlocks",
          rationale: "汇总架构审计结果",
        },
      },
    ],
    "agent:bot",
  );
  validateTree(tree, schema);
  const back = roundtrip(tree);
  assert.deepEqual(back, tree);
  assert.equal(back.blocks["PROV_P1"]!.props["provenance"], undefined);

  const ydoc = treeToYDoc(tree, schema);
  const fromY = yDocToTree(ydoc, schema, { authorFallback: "agent:bot" });
  assert.deepEqual(fromY, tree);
});



