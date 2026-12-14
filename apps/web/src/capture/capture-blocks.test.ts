/**
 * 快速捕获拼出的块树必须能被服务端规范化、并能投影成编辑器文档。
 * 拼错结构（容器里塞内联、叶子挂子块）在这里就该炸，而不是到协作投影时整篇打不开。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree } from "@syno/blocks";
import { getSchema, treeToDoc, validateTree, treeToMarkdown } from "@syno/editor";
import { buildCaptureBlocks, readCaptureParams, captureIsEmpty, prepareCaptureDraft } from "./capture-blocks.ts";

const NOW = new Date(2026, 10, 19, 9, 5);

test("merges selected and inline tags and writes them in each capture header", () => {
  for (const kind of ["note", "todo", "quote"] as const) {
    const draft = prepareCaptureDraft({ kind, text: "#idea 内容 #工作", tags: ["玩乐", "idea"] });
    assert.equal(draft.text, " 内容 ");
    assert.deepEqual(draft.tags, ["玩乐", "idea", "工作"]);
    assert.match(JSON.stringify(buildCaptureBlocks(draft)), /#玩乐 #idea #工作/);
  }
});

function project(blocks: ReturnType<typeof buildCaptureBlocks>) {
  const tree = normalizeTree(blocks as never, "p_test");
  const schema = getSchema();
  validateTree(tree, schema);
  treeToDoc(tree, schema);
  return { tree, md: treeToMarkdown(tree) };
}

test("闪念：时间戳加粗 + 多行正文", () => {
  const { md } = project(buildCaptureBlocks({ kind: "note", text: "第一行\n第二行" }, NOW));
  assert.match(md, /\*\*2026-11-19 09:05 · 闪念\*\*/);
  assert.match(md, /第一行/);
  assert.match(md, /第二行/);
});

test("待办：每个非空行一条未勾选任务，去掉手写的 - [ ] 前缀", () => {
  const { tree, md } = project(buildCaptureBlocks({ kind: "todo", text: "- [ ] 买牛奶\n\n回邮件\n" }, NOW));
  const items = Object.values(tree.blocks).filter((b) => b.type === "taskItem");
  assert.equal(items.length, 2);
  assert.ok(items.every((b) => b.props.checked === false));
  assert.match(md, /买牛奶/);
  assert.doesNotMatch(md, /\[ \] \[ \]/);
});

test("摘录：引用块 + 来源链接；非 http 链接被丢弃", () => {
  const ok = project(
    buildCaptureBlocks({ kind: "quote", text: "好句子", sourceUrl: "https://example.com/a", sourceTitle: "示例文章" }, NOW),
  );
  assert.match(ok.md, /^> /m);
  assert.match(ok.md, /\[示例文章\]\(https:\/\/example\.com\/a\)/);

  const bad = project(buildCaptureBlocks({ kind: "quote", text: "x", sourceUrl: "javascript:alert(1)" }, NOW));
  assert.doesNotMatch(bad.md, /javascript:/);
});

test("分享目标参数：链接从正文里拆出来，默认归为摘录", () => {
  const r = readCaptureParams("?capture_title=%E6%A0%87%E9%A2%98&capture_text=%E7%9C%8B%E7%9C%8B%20https%3A%2F%2Fa.io%2Fx");
  assert.equal(r.open, true);
  assert.equal(r.draft.kind, "quote");
  assert.equal(r.draft.sourceUrl, "https://a.io/x");
  assert.equal(r.draft.text, "看看");
  assert.equal(readCaptureParams("?capture=1").open, true);
  assert.equal(readCaptureParams("?n=abc").open, false);
  assert.equal(captureIsEmpty({ kind: "note", text: "  " }), true);
});
