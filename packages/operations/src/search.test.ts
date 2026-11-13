/**
 * 块级命中的纯函数测试。
 *
 * 片段生成曾经是把整篇 JSON 序列化后从中间硬切，会把
 * `{"type":"paragraph","content":[...` 混进结果里。这里盯着
 * 「片段里只能是块的文字」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { BlockTree } from "@syno/blocks";
import { findBlock } from "./ops/search.js";

const tree: BlockTree = {
  version: 1,
  root: ["h1", "p1", "p2"],
  blocks: {
    h1: { id: "h1", type: "heading", content: [{ type: "text", text: "项目周报" }], props: { level: 1 }, author: "h", children: [] },
    p1: { id: "p1", type: "paragraph", content: [{ type: "text", text: "这周做完了镜像脚本。" }], props: {}, author: "h", children: [] },
    p2: { id: "p2", type: "paragraph", content: [{ type: "text", text: "下周开始搜索面板。" }], props: {}, author: "h", children: [] },
  },
};

test("命中返回块 ID 与块内文字", () => {
  const hit = findBlock(tree, "镜像");
  assert.equal(hit?.blockId, "p1");
  assert.equal(hit?.snippet, "这周做完了镜像脚本。");
});

test("片段里不含任何结构字段名", () => {
  const hit = findBlock(tree, "搜索");
  assert.ok(hit);
  assert.ok(!hit.snippet.includes("content"), `片段被结构污染: ${hit.snippet}`);
  assert.ok(!hit.snippet.includes("\"type\""), `片段被结构污染: ${hit.snippet}`);
});

test("多个块都命中时取文档顺序里的第一个", () => {
  assert.equal(findBlock(tree, "周")?.blockId, "h1");
});

test("长块只截取命中附近，前后加省略号", () => {
  const long: BlockTree = {
    version: 1,
    root: ["p"],
    blocks: {
      p: {
        id: "p",
        type: "paragraph",
        content: [{ type: "text", text: "甲".repeat(200) + "关键词" + "乙".repeat(200) }],
        props: {},
        author: "h",
        children: [],
      },
    },
  };
  const hit = findBlock(long, "关键词");
  assert.ok(hit);
  assert.ok(hit.snippet.length < 120, `片段太长: ${hit.snippet.length}`);
  assert.ok(hit.snippet.includes("关键词"));
  assert.ok(hit.snippet.startsWith("…") && hit.snippet.endsWith("…"));
});

test("没有块树 / 找不到时返回 null（交给标题兜底）", () => {
  assert.equal(findBlock(null, "任意"), null);
  assert.equal(findBlock(tree, "字里没有的词"), null);
});

test("大小写不敏感", () => {
  const t: BlockTree = {
    version: 1,
    root: ["p"],
    blocks: {
      p: { id: "p", type: "paragraph", content: [{ type: "text", text: "Deploy Pipeline 坏了" }], props: {}, author: "h", children: [] },
    },
  };
  assert.equal(findBlock(t, "deploy")?.blockId, "p");
});

test("空文字块被跳过，不产生空片段", () => {
  const t: BlockTree = {
    version: 1,
    root: ["e", "p"],
    blocks: {
      e: { id: "e", type: "paragraph", content: [], props: {}, author: "h", children: [] },
      p: { id: "p", type: "paragraph", content: [{ type: "text", text: "有内容" }], props: {}, author: "h", children: [] },
    },
  };
  assert.equal(findBlock(t, "有内容")?.blockId, "p");
});
