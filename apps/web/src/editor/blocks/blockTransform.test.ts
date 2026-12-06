import test from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@tiptap/pm/state";
import { getSchema } from "@tiptap/core";
import { synoExtensions } from "@syno/editor";
import {
  BLOCK_TRANSFORM_OPTIONS,
  applyBlockColor,
  getBlockTargetType,
  transformBlockAtPos,
  transformBlockById,
  transformBlocksByIds,
  transformSelectionBlock,
  type BlockTransformTarget,
} from "./blockTransform.ts";

const schema = getSchema(synoExtensions());

function stateWithDoc(content: Parameters<typeof schema.nodeFromJSON>[0]): EditorState {
  const doc = schema.nodeFromJSON(content);
  return EditorState.create({ schema, doc });
}

test("全部 11 种块类型链式连续互转不抛错且完整保留文本内容", () => {
  const sequence: BlockTransformTarget[] = [
    "paragraph",
    "heading1",
    "heading2",
    "heading3",
    "blockquote",
    "callout",
    "toggle",
    "codeBlock",
    "taskList",
    "bulletList",
    "orderedList",
    "paragraph",
  ];

  let state = stateWithDoc({
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "blk-chain-1" },
        content: [{ type: "text", text: "保持文本不丢失 123" }],
      },
    ],
  });

  for (const target of sequence) {
    const tr = transformBlockById(state, "blk-chain-1", target);
    assert.ok(tr, `应能转换到 ${target}`);
    state = state.apply(tr);
    assert.doesNotThrow(() => state.doc.check(), `转换到 ${target} 后文档结构应合法`);
    const first = state.doc.firstChild;
    assert.ok(first);
    assert.equal(getBlockTargetType(first), target, `转换后节点类型应为 ${target}`);
    assert.equal(first.attrs["blockId"], "blk-chain-1", `转换到 ${target} 后应保留 blockId`);
    assert.equal(first.textContent.trim(), "保持文本不丢失 123", `转换到 ${target} 后文本应不丢失`);
  }
});

test("任意两两块类型（11 × 11 = 121 组合）互转均 0 RangeError 且文本保留", () => {
  const targets = BLOCK_TRANSFORM_OPTIONS.map((o) => o.id);

  for (const srcTarget of targets) {
    const baseState = stateWithDoc({
      type: "doc",
      content: [
        {
          type: "paragraph",
          attrs: { blockId: "blk-matrix" },
          content: [{ type: "text", text: "矩阵测试内容" }],
        },
      ],
    });
    const toSrc = transformBlockById(baseState, "blk-matrix", srcTarget);
    assert.ok(toSrc);
    const srcState = baseState.apply(toSrc);

    for (const dstTarget of targets) {
      const toDst = transformBlockById(srcState, "blk-matrix", dstTarget);
      assert.ok(toDst, `${srcTarget} → ${dstTarget} 应返回有效事务`);
      const dstState = srcState.apply(toDst);
      assert.doesNotThrow(() => dstState.doc.check(), `${srcTarget} → ${dstTarget} schema 应合法`);
      assert.equal(
        dstState.doc.firstChild?.textContent.trim(),
        "矩阵测试内容",
        `${srcTarget} → ${dstTarget} 应保留文本`,
      );
    }
  }
});

test("折叠块含标题与正文转换为其他块时同时保留标题与正文，多段容器转为折叠块时首段进 toggleTitle", () => {
  const state = stateWithDoc({
    type: "doc",
    content: [
      {
        type: "callout",
        attrs: { blockId: "blk-callout", tone: "blue", icon: "🚀" },
        content: [
          { type: "paragraph", content: [{ type: "text", text: "第一行标题" }] },
          { type: "paragraph", content: [{ type: "text", text: "第二行正文" }] },
        ],
      },
    ],
  });

  // callout -> toggle：首段进 toggleTitle，次段进正文
  const toToggle = transformBlockById(state, "blk-callout", "toggle");
  assert.ok(toToggle);
  const toggleState = state.apply(toToggle);
  const toggleNode = toggleState.doc.firstChild!;
  assert.equal(toggleNode.type.name, "toggle");
  assert.equal(toggleNode.child(0).type.name, "toggleTitle");
  assert.equal(toggleNode.child(0).textContent, "第一行标题");
  assert.equal(toggleNode.child(1).textContent, "第二行正文");

  // toggle -> bulletList：两条均保留为列表项
  const toList = transformBlockById(toggleState, "blk-callout", "bulletList");
  assert.ok(toList);
  const listState = toggleState.apply(toList);
  const listNode = listState.doc.firstChild!;
  assert.equal(listNode.type.name, "bulletList");
  assert.equal(listNode.childCount, 2);
  assert.equal(listNode.child(0).textContent, "第一行标题");
  assert.equal(listNode.child(1).textContent, "第二行正文");
});

test("transformSelectionBlock 可按当前选区转换，transformBlockAtPos 兼容行内 marks 保留", () => {
  const state = stateWithDoc({
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "blk-rich" },
        content: [
          { type: "text", text: "加粗词", marks: [{ type: "bold" }] },
          { type: "text", text: "普通词" },
        ],
      },
    ],
  });

  const tr = transformSelectionBlock(state, "heading2");
  assert.ok(tr);
  const next = state.apply(tr);
  const h2 = next.doc.firstChild!;
  assert.equal(h2.type.name, "heading");
  assert.equal(h2.attrs["level"], 2);
  assert.equal(h2.firstChild?.marks.some((m) => m.type.name === "bold"), true);

  // 转到代码块再转回段落不崩
  const trCode = transformBlockAtPos(next, 0, "codeBlock");
  assert.ok(trCode);
  const codeState = next.apply(trCode);
  assert.equal(codeState.doc.firstChild?.type.name, "codeBlock");
  assert.equal(codeState.doc.firstChild?.textContent, "加粗词普通词");
});

test("applyBlockColor 为整块文字设置与清除文字色和背景高亮", () => {
  const state = stateWithDoc({
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "blk-color" },
        content: [{ type: "text", text: "彩色文字段落" }],
      },
    ],
  });

  const trText = applyBlockColor(state, "blk-color", "text", "var(--notion-text-red)");
  assert.ok(trText);
  const s1 = state.apply(trText);
  const marks1 = s1.doc.firstChild!.firstChild!.marks;
  assert.equal(
    marks1.find((m) => m.type.name === "textStyle")?.attrs["color"],
    "var(--notion-text-red)",
  );

  const trBg = applyBlockColor(s1, "blk-color", "background", "var(--notion-bg-yellow)");
  assert.ok(trBg);
  const s2 = s1.apply(trBg);
  const marks2 = s2.doc.firstChild!.firstChild!.marks;
  assert.equal(
    marks2.find((m) => m.type.name === "highlight")?.attrs["color"],
    "var(--notion-bg-yellow)",
  );

  // 清除文字色与背景色
  const trClearText = applyBlockColor(s2, "blk-color", "text", null);
  assert.ok(trClearText);
  const s3 = s2.apply(trClearText);
  const trClearBg = applyBlockColor(s3, "blk-color", "background", null);
  assert.ok(trClearBg);
  const s4 = s3.apply(trClearBg);
  assert.equal(s4.doc.firstChild!.firstChild!.marks.length, 0);
});

test("transformBlocksByIds 在单事务内批量转换多个异构块并保留所有 blockId", () => {
  const state = stateWithDoc({
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "blk-m-1" },
        content: [{ type: "text", text: "第一段" }],
      },
      {
        type: "blockquote",
        attrs: { blockId: "blk-m-2" },
        content: [{ type: "paragraph", content: [{ type: "text", text: "引用段落" }] }],
      },
      {
        type: "paragraph",
        attrs: { blockId: "blk-m-3" },
        content: [{ type: "text", text: "未选中尾部" }],
      },
    ],
  });

  const tr = transformBlocksByIds(state, ["blk-m-1", "blk-m-2"], "heading2");
  assert.ok(tr);
  assert.equal(tr.docChanged, true);
  assert.equal(tr.steps.length, 2, "批量转换必须在单个事务内完成，支持一步撤销");
  const next = state.apply(tr);
  assert.equal(next.doc.child(0).type.name, "heading");
  assert.equal(next.doc.child(0).attrs["level"], 2);
  assert.equal(next.doc.child(0).attrs["blockId"], "blk-m-1");
  assert.equal(next.doc.child(0).textContent, "第一段");
  assert.equal(next.doc.child(1).type.name, "heading");
  assert.equal(next.doc.child(1).attrs["blockId"], "blk-m-2");
  assert.equal(next.doc.child(1).textContent, "引用段落");
  assert.equal(next.doc.child(2).type.name, "paragraph");
  assert.equal(next.doc.child(2).attrs["blockId"], "blk-m-3");
});
