import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree, type BlockTree } from "@syno/blocks";
import { docToTree, treeToDoc } from "./codec.js";
import { getSchema } from "./schema.js";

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
