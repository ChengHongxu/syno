import assert from "node:assert/strict";
import test from "node:test";
import {
  formatSearchBreadcrumb,
  isDuplicatePreviewHeading,
  isDuplicatePreviewSnippet,
  tokenizeSearchHighlight,
} from "./search-preview.ts";

test("search breadcrumbs omit duplicate space and folder names", () => {
  assert.equal(formatSearchBreadcrumb(["MyVault", " MyVault ", "指南", "", "指南"]), "MyVault / 指南");
  assert.equal(formatSearchBreadcrumb(["MyVault", "专题", "归档", "专题"]), "MyVault / 专题 / 归档 / 专题");
});

test("Chinese search highlighting keeps compounds and strips surrounding punctuation", () => {
  assert.deepEqual(tokenizeSearchHighlight("「长文档」"), ["长文档"]);
  assert.deepEqual(tokenizeSearchHighlight("长文档！"), ["长文档"]);
  assert.deepEqual(tokenizeSearchHighlight("长文档，排版"), ["长文档", "排版"]);
  assert.deepEqual(tokenizeSearchHighlight("长文档 ， 排版"), ["长文档", "排版"]);
  assert.deepEqual(tokenizeSearchHighlight("设计看板，长文档"), ["设计", "看板", "长文档"]);
  assert.deepEqual(tokenizeSearchHighlight("snake_case SNAKE_CASE"), ["snake_case"]);
});

test("search previews collapse a repeated headline or excerpt", () => {
  assert.equal(isDuplicatePreviewSnippet(" 开始   检索 ", "开始 检索"), true);
  assert.equal(isDuplicatePreviewSnippet("…检索的正文…", "这就是检索的正文。"), true);
  assert.equal(isDuplicatePreviewSnippet("…排版、索引与权限说明可以一起作为团队参考材料。", "本页的排版、索引与权限说明可以一起作为团队参考材…"), true);
  assert.equal(isDuplicatePreviewSnippet("…来自另一个小节的摘要…", "当前小节的摘要。"), false);
  const lines = ["第 1 章", "段落 2：长文档用于验证块级懒渲染。"];
  assert.equal(isDuplicatePreviewSnippet("段落 2：长文档用于验证块级懒渲染。", lines), true);
  assert.equal(isDuplicatePreviewHeading("第 1 章", lines), true);
  assert.equal(isDuplicatePreviewHeading("总览 / 第 1 章", lines), true);
  assert.equal(isDuplicatePreviewHeading("第 8 章", lines), false);
});
