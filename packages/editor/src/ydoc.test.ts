import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { normalizeTree } from "@syno/blocks";
import { getSchema } from "./schema.js";
import { migrateLegacyYDoc, replaceYDoc, seedClientId, treeToYDoc, yDocToTree } from "./ydoc.js";

const schema = getSchema();

function sampleTree() {
  return normalizeTree(
    [
      { type: "heading", props: { level: 2 }, text: "标题" },
      { type: "paragraph", text: "第一段" },
      { type: "paragraph", text: "第二段" },
    ],
    "human:cheng",
  );
}

test("块树 → Y.Doc → 块树：结构与 ID 一致", () => {
  const tree = sampleTree();
  const ydoc = treeToYDoc(tree, schema);
  const back = yDocToTree(ydoc, schema);
  assert.deepEqual(back.root, tree.root);
  assert.equal(Object.keys(back.blocks).length, Object.keys(tree.blocks).length);
  for (const id of tree.root) {
    assert.equal(back.blocks[id]!.content.map((n) => n.text).join(""), tree.blocks[id]!.content.map((n) => n.text).join(""));
  }
});

test("空 Y.Doc → 空块树（不伪造段落）", () => {
  assert.deepEqual(yDocToTree(new Y.Doc(), schema), { version: 1, root: [], blocks: {} });
});

test("同一 clientId 重复播种：内容不叠，块 ID 不重复", () => {
  // 服务端在协作二进制缺失时会重新播种。clientID 随机时，重播的整棵树
  // 会被当成「另一个客户端插入的同样内容」合并进来，块 ID 重复后整篇
  // 文档再也落不了库。固定 clientID 让重播与已有结构完全重合，合并是空操作
  const tree = sampleTree();
  const clientId = seedClientId("01M7CA1BAX3XP1YGVH93AZPEH4");
  const updates = [0, 1, 2].map(() => Y.encodeStateAsUpdate(treeToYDoc(tree, schema, { clientId })));

  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.mergeUpdates(updates));

  assert.equal(doc.getXmlFragment("content").length, tree.root.length);
  assert.deepEqual(yDocToTree(doc, schema).root, tree.root);
});

test("随机 clientID 重复播种会叠出重复块 ID（固定 ID 要防的就是这个）", () => {
  const tree = sampleTree();
  const updates = [0, 1, 2].map(() => Y.encodeStateAsUpdate(treeToYDoc(tree, schema)));
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.mergeUpdates(updates));

  assert.throws(() => yDocToTree(doc, schema), /重复的块 ID/);
});

test("seedClientId：同一 nodeId 稳定，不同 nodeId 不同", () => {
  assert.equal(seedClientId("01M7CA1BAX3XP1YGVH93AZPEH4"), seedClientId("01M7CA1BAX3XP1YGVH93AZPEH4"));
  assert.notEqual(seedClientId("01M7CA1BAX3XP1YGVH93AZPEH4"), seedClientId("01M7FJMCCQJ4Z0ZG809X80442N"));
  for (const id of ["01M7CA1BAX3XP1YGVH93AZPEH4", "01M7FJMCCQJ4Z0ZG809X80442N", "x"]) {
    const v = seedClientId(id);
    assert.ok(Number.isInteger(v) && v > 0 && v <= 0xffffffff);
  }
});

test("两端并发编辑不同块 → 合并后两边改动都在", () => {
  const base = treeToYDoc(sampleTree(), schema);
  const alice = new Y.Doc();
  const bob = new Y.Doc();
  Y.applyUpdate(alice, Y.encodeStateAsUpdate(base));
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(base));

  const baseTree = yDocToTree(base, schema);
  const [headId, p1, p2] = baseTree.root;

  // Y.XmlFragment 只能按下标取节点；顺序与块树的 root 一致，先断言身份再改
  const blockAt = (doc: Y.Doc, index: number, expectedId: string): Y.XmlElement => {
    const el = doc.getXmlFragment("content").get(index) as Y.XmlElement;
    assert.equal(el.getAttribute("blockId"), expectedId, "Y 里的块顺序应与块树 root 一致");
    return el;
  };
  // 直接对段落元素操作：prosemirror 绑定里，段落的文字就是 Y.XmlText 子节点
  const retype = (doc: Y.Doc, index: number, expectedId: string, text: string) => {
    doc.transact(() => {
      const para = blockAt(doc, index, expectedId);
      para.delete(0, para.length);
      para.insert(0, [new Y.XmlText(text)]);
    });
  };
  void headId;

  retype(alice, 1, p1!, "甲改过的第一段");
  retype(bob, 2, p2!, "乙改过的第二段");

  // 双向同步（模拟服务端转发）
  Y.applyUpdate(alice, Y.encodeStateAsUpdate(bob));
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(alice));

  const mergedIds = yDocToTree(alice, schema).root;
  assert.deepEqual(mergedIds, baseTree.root, "合并后块顺序与 ID 不变");
  const text = (doc: Y.Doc) => {
    const t = yDocToTree(doc, schema);
    return t.root.map((id) => t.blocks[id]!.content.map((n) => n.text ?? "").join(""));
  };
  assert.ok(text(alice).includes("甲改过的第一段"));
  assert.ok(text(alice).includes("乙改过的第二段"));
  assert.deepEqual(text(alice), text(bob), "两端收敛到同一结果");
});

test("两端同时插入新块 → 合并后 ID 不重复、不丢块", () => {
  const base = treeToYDoc(normalizeTree([{ type: "paragraph", text: "基" }], "human:cheng"), schema);
  const alice = new Y.Doc();
  const bob = new Y.Doc();
  Y.applyUpdate(alice, Y.encodeStateAsUpdate(base));
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(base));

  const insert = (doc: Y.Doc, text: string, id: string) => {
    doc.transact(() => {
      const fragment = doc.getXmlFragment("content");
      const p = new Y.XmlElement("paragraph");
      p.setAttribute("blockId", id);
      const t = new Y.XmlText();
      t.insert(0, text);
      p.insert(0, [t]);
      fragment.insert(fragment.length, [p]);
    });
  };
  insert(alice, "甲追加", "ALICE000000000000000000001");
  insert(bob, "乙追加", "BOB00000000000000000000001");

  Y.applyUpdate(alice, Y.encodeStateAsUpdate(bob));
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(alice));

  const tree = yDocToTree(alice, schema);
  const ids = Object.keys(tree.blocks);
  assert.equal(new Set(ids).size, ids.length, "块 ID 无重复");
  assert.equal(tree.root.length, 3, "原有 1 块 + 两端各 1 块");
  const texts = tree.root.map((id) => tree.blocks[id]!.content.map((n) => n.text ?? "").join(""));
  assert.ok(texts.includes("甲追加"));
  assert.ok(texts.includes("乙追加"));
});

test("replaceYDoc：整体覆盖不残留旧块（导入场景）", () => {
  const ydoc = treeToYDoc(sampleTree(), schema);
  const replacement = normalizeTree([{ type: "paragraph", text: "全新的内容" }], "human:cheng");
  replaceYDoc(replacement, schema, ydoc);
  const tree = yDocToTree(ydoc, schema);
  assert.deepEqual(tree.root, replacement.root);
  assert.equal(Object.keys(tree.blocks).length, 1);
});

test("N2-A 块与标记：toggle / callout / image / codeBlock / marks 经 Y.Doc 无损往返", () => {
  const tree = normalizeTree(
    [
      {
        type: "toggle",
        props: { summary: "协同折叠标题", open: true },
        children: [{ type: "paragraph", text: "折叠内正文" }],
      },
      {
        type: "callout",
        props: { tone: "purple", icon: "✨" },
        children: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "下划线", marks: ["underline"] },
              { type: "text", text: "紫字", marks: [{ type: "textStyle", attrs: { color: "#7c3aed" } }] },
              { type: "text", text: "高亮", marks: [{ type: "highlight", attrs: { color: "#ede9fe" } }] },
            ],
          },
        ],
      },
      {
        type: "image",
        props: { src: "https://example.com/x.png", alt: "图", width: 60, align: "right", caption: "图注" },
      },
      {
        type: "codeBlock",
        props: { language: "rust", wrap: true },
        text: "fn main() {}",
      },
    ],
    "human:cheng",
  );

  const ydoc = treeToYDoc(tree, schema);
  const back = yDocToTree(ydoc, schema);
  assert.deepEqual(back.root, tree.root);

  const [toggleId, calloutId, imgId, codeId] = back.root;
  assert.equal(back.blocks[toggleId!]!.props["summary"], "协同折叠标题");
  assert.equal(back.blocks[toggleId!]!.props["open"], true);
  assert.equal(back.blocks[toggleId!]!.children.length, 1);

  assert.equal(back.blocks[calloutId!]!.props["tone"], "purple");
  assert.equal(back.blocks[calloutId!]!.props["icon"], "✨");
  const calloutPara = back.blocks[back.blocks[calloutId!]!.children[0]!]!;
  assert.deepEqual(calloutPara.content, tree.blocks[tree.blocks[calloutId!]!.children[0]!]!.content);

  assert.equal(back.blocks[imgId!]!.props["width"], 60);
  assert.equal(back.blocks[imgId!]!.props["align"], "right");
  assert.equal(back.blocks[imgId!]!.props["caption"], "图注");

  assert.equal(back.blocks[codeId!]!.props["language"], "rust");
  assert.equal(back.blocks[codeId!]!.props["wrap"], true);
});

test("旧版 Y.Doc（无 toggleTitle 的 toggle）：yDocToTree 与 migrateLegacyYDoc 平滑迁移", () => {
  const legacyDoc = new Y.Doc();
  legacyDoc.transact(() => {
    const frag = legacyDoc.getXmlFragment("content");
    const toggle = new Y.XmlElement("toggle");
    toggle.setAttribute("blockId", "01LEGACYTOGGLE000000000001");
    toggle.setAttribute("summary", "历史折叠标题");
    toggle.setAttribute("open", false as unknown as string);
    const body = new Y.XmlElement("paragraph");
    body.setAttribute("blockId", "01LEGACYBODY00000000000002");
    body.insert(0, [new Y.XmlText("历史正文")]);
    toggle.insert(0, [body]);
    frag.insert(0, [toggle]);
  });

  // 未调用 migrateLegacyYDoc 前 yDocToTree 也能安全读取
  const beforeMigrate = yDocToTree(legacyDoc, schema);
  const b0 = beforeMigrate.blocks["01LEGACYTOGGLE000000000001"]!;
  assert.equal(b0.props["summary"], "历史折叠标题");
  assert.equal(b0.children.length, 1);

  // 原地迁移后首节点为 toggleTitle，再次调用幂等返回 false
  assert.equal(migrateLegacyYDoc(legacyDoc), true);
  assert.equal(migrateLegacyYDoc(legacyDoc), false);

  const toggleEl = legacyDoc.getXmlFragment("content").get(0) as Y.XmlElement;
  const firstChild = toggleEl.get(0) as Y.XmlElement;
  assert.equal(firstChild.nodeName, "toggleTitle");
  assert.equal(toggleEl.getAttribute("summary"), undefined);

  const afterMigrate = yDocToTree(legacyDoc, schema);
  assert.equal(afterMigrate.blocks["01LEGACYTOGGLE000000000001"]!.props["summary"], "历史折叠标题");
  assert.equal(
    afterMigrate.blocks["01LEGACYBODY00000000000002"]!.content[0]!.text,
    "历史正文",
  );
});

test("N3-A 目录块：toc 块经 Y.Doc 无损往返并保留块 ID", () => {
  const tree = normalizeTree(
    [
      { type: "toc" },
      { type: "heading", props: { level: 1 }, text: "架构概览" },
      { type: "heading", props: { level: 2 }, text: "模块划分" },
      { type: "paragraph", text: "说明" },
    ],
    "human:cheng",
  );
  const ydoc = treeToYDoc(tree, schema);
  const back = yDocToTree(ydoc, schema);
  assert.deepEqual(back.root, tree.root);
  const tocId = tree.root[0]!;
  assert.equal(back.blocks[tocId]!.type, "toc");
  assert.deepEqual(back.blocks[tocId]!.content, []);
  assert.deepEqual(back.blocks[tocId]!.children, []);
});

test("N5-A 内联数据库块：inlineDatabase 经 Y.Doc 同步无损往返（含 collectionId/viewType/linked/viewConfig）", () => {
  const viewConfig = {
    filters: [{ field: "status", op: "eq", value: "进行中" }],
    sorts: [{ field: "updatedAt", dir: "desc" }],
    groupBy: "assignee",
    hiddenColumns: ["notes"],
  };
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 2 }, text: "研发看板" },
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JCOL00000000000000000100",
          viewType: "kanban",
          linked: true,
          viewConfig,
        },
      },
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JCOL00000000000000000101",
          viewType: "list",
          linked: false,
        },
      },
    ],
    "human:cheng",
  );
  const srcDoc = treeToYDoc(tree, schema);
  const syncedDoc = new Y.Doc();
  Y.applyUpdate(syncedDoc, Y.encodeStateAsUpdate(srcDoc));

  const back = yDocToTree(syncedDoc, schema);
  assert.deepEqual(back.root, tree.root);

  const db1 = back.blocks[tree.root[1]!]!;
  assert.equal(db1.type, "inlineDatabase");
  assert.equal(db1.props["collectionId"], "01JCOL00000000000000000100");
  assert.equal(db1.props["viewType"], "kanban");
  assert.equal(db1.props["linked"], true);
  assert.deepEqual(db1.props["viewConfig"], viewConfig);

  const db2 = back.blocks[tree.root[2]!]!;
  assert.equal(db2.type, "inlineDatabase");
  assert.equal(db2.props["collectionId"], "01JCOL00000000000000000101");
  assert.equal(db2.props["viewType"], "list");
  assert.equal(db2.props["linked"], false);
  assert.equal("viewConfig" in db2.props, false);
});

test("N6-A 块与评论标记：columnList/column/mathBlock/inlineMath/bookmark/fileBlock/subpage/toggle(level)/comment 经 Y.Doc 同步无损往返", () => {
  const tree = normalizeTree(
    [
      {
        type: "toggle",
        props: { summary: "协作折叠标题", open: true, level: 2 },
        children: [{ type: "paragraph", text: "折叠正文" }],
      },
      {
        type: "columnList",
        children: [
          {
            type: "column",
            props: { width: 0.3 },
            children: [{ type: "paragraph", text: "左栏" }],
          },
          {
            type: "column",
            props: { width: 0.7 },
            children: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "公式 " },
                  { type: "inlineMath", latex: "\\alpha + \\beta" },
                  {
                    type: "text",
                    text: " 评论高亮",
                    marks: [{ type: "comment", attrs: { commentId: "01JCMT00000000000000000077" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "mathBlock",
        props: { latex: "f(x) = \\sin(x)" },
      },
      {
        type: "bookmark",
        props: {
          url: "https://example.com/n6",
          title: "N6 书签",
          description: "同步测试",
          favicon: "https://example.com/f.ico",
          image: "https://example.com/i.png",
        },
      },
      {
        type: "fileBlock",
        props: {
          fileId: "01JFILE0000000000000000077",
          name: "design.fig",
          size: 55555,
          mimeType: "application/octet-stream",
          caption: "设计稿",
        },
      },
      {
        type: "subpage",
        props: {
          nodeId: "01JSUB00000000000000000077",
          title: "子页面卡片",
          icon: "🗂️",
        },
      },
    ],
    "human:cheng",
  );

  const srcDoc = treeToYDoc(tree, schema);
  const syncedDoc = new Y.Doc();
  Y.applyUpdate(syncedDoc, Y.encodeStateAsUpdate(srcDoc));

  const back = yDocToTree(syncedDoc, schema);
  assert.deepEqual(back.root, tree.root);

  const [toggleId, colListId, mathId, bmId, fileId, subId] = tree.root;
  assert.equal(back.blocks[toggleId!]!.props["level"], 2);
  assert.equal(back.blocks[toggleId!]!.props["summary"], "协作折叠标题");

  const colList = back.blocks[colListId!]!;
  assert.equal(colList.children.length, 2);
  assert.equal(back.blocks[colList.children[0]!]!.props["width"], 0.3);
  const col1 = back.blocks[colList.children[1]!]!;
  assert.equal(col1.props["width"], 0.7);
  const col1Para = back.blocks[col1.children[0]!]!;
  assert.deepEqual(col1Para.content[1], { type: "inlineMath", latex: "\\alpha + \\beta" });
  assert.deepEqual(col1Para.content[2], {
    type: "text",
    text: " 评论高亮",
    marks: [{ type: "comment", attrs: { commentId: "01JCMT00000000000000000077" } }],
  });

  assert.equal(back.blocks[mathId!]!.props["latex"], "f(x) = \\sin(x)");
  assert.equal(back.blocks[bmId!]!.props["url"], "https://example.com/n6");
  assert.equal(back.blocks[bmId!]!.props["title"], "N6 书签");
  assert.equal(back.blocks[fileId!]!.props["fileId"], "01JFILE0000000000000000077");
  assert.equal(back.blocks[fileId!]!.props["size"], 55555);
  assert.equal(back.blocks[subId!]!.props["nodeId"], "01JSUB00000000000000000077");
  assert.equal(back.blocks[subId!]!.props["icon"], "🗂️");
});

