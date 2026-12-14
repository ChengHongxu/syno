import assert from "node:assert/strict";
import { test } from "node:test";
import { extractCaptureTags, normalizeTags, parseTagQuery } from "./tags.ts";

test("normalizes tags like the server and preserves case and Unicode", () => {
  assert.deepEqual(normalizeTags([" ## 工作  ", "工作", "#  read   later", "#", 5, "Idea", "idea", "a\tb"]),
    ["工作", "read later", "Idea", "idea"]);
  assert.deepEqual(normalizeTags(["👋".repeat(64), "👋".repeat(65)]), ["👋".repeat(64)]);
  assert.deepEqual(normalizeTags(null), []);
});

test("extracts standalone search tags and keeps fragments inside words and URLs", () => {
  assert.deepEqual(parseTagQuery("#工作  会议 #idea 回顾 #工作 https://example.org/#section"), {
    text: "会议 回顾 https://example.org/#section", tags: ["工作", "idea"],
  });
  assert.deepEqual(parseTagQuery("#读书 #生活"), { text: "", tags: ["读书", "生活"] });
  assert.deepEqual(parseTagQuery('整理 #"read later"'), { text: "整理", tags: ["read later"] });
});

test("quick capture extracts tags at the edges while preserving line breaks and the body", () => {
  assert.deepEqual(extractCaptureTags(" #工作 #idea\n第一行 #正文\n第二行 #玩乐 #idea  "), {
    text: "第一行 #正文\n第二行", tags: ["工作", "idea", "玩乐"],
  });
});
