import assert from "node:assert/strict";
import { test } from "node:test";
import { TAG_COLOR_OPTIONS, appendTagValues, defaultTagColor, resolveTagColor, extractCaptureTags, hasAllTags, normalizeTags, parseTagQuery } from "./tags.ts";

test("normalizes tags like the server and preserves case and Unicode", () => {
  assert.deepEqual(normalizeTags([" ## 工作  ", "工作", "#  read   later", "#", 5, "Idea", "idea", "a\tb"]),
    ["工作", "read later", "Idea", "idea"]);
  assert.deepEqual(normalizeTags(["👋".repeat(64), "👋".repeat(65)]), ["👋".repeat(64)]);
  assert.deepEqual(normalizeTags(null), []);
});

test("appends new values even when the existing list contains duplicates", () => {
  assert.deepEqual(appendTagValues(["old", "old"], " new，new, old "), ["old", "new"]);
  assert.equal(appendTagValues(["old", "old"], "old,  "), null);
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
    text: "  \n第一行 #正文\n第二行    ", tags: ["工作", "idea", "玩乐"],
  });
});

test("quick capture preserves invalid and quoted hashtag prose and its whitespace", () => {
  const oversized = "#" + "👋".repeat(65);
  for (const text of [
    '  #"read later"  keep  the spacing\r\n\t  ',
    '  a sentence\n\t  #"read later"  ',
    '  #"read #later  ',
    "  " + oversized + "   prose\t#   ",
    "  prose\t  " + oversized + "  ",
    "  prose\n #idea,  ",
    '  #idea"quoted"  prose  ',
    "  #idea,  prose  ",
    "  prose   #internal remains here  ",
  ]) {
    assert.deepEqual(extractCaptureTags(text), { text, tags: [] });
  }
  assert.deepEqual(extractCaptureTags('#idea  #"read later"\n  prose  ' + oversized + ' \t #生活  '), {
    text: '  #"read later"\n  prose  ' + oversized + ' \t   ', tags: ["idea", "生活"],
  });
  assert.deepEqual(extractCaptureTags("  #工作\t#生活  "), { text: "  \t  ", tags: ["工作", "生活"] });
});

test("tag filters require each selected tag and allow an empty selection", () => {
  const tags = new Set(["工作", "idea"]);
  assert.ok(hasAllTags(tags, []));
  assert.ok(hasAllTags(tags, ["idea", "工作"]));
  assert.equal(hasAllTags(tags, ["工作", "生活"]), false);
});

test("automatic tag colors are stable and cover all nine non-gray colors", () => {
  const tags = ["工作", "设计", "read later", ...Array.from({ length: 100 }, (_, index) => `tag ${index}`)];
  const colors = tags.map(defaultTagColor);
  assert.deepEqual(tags.map(defaultTagColor), colors);
  assert.deepEqual(new Set(colors), new Set(TAG_COLOR_OPTIONS.slice(1).map(({ color }) => color)));
  assert.deepEqual(TAG_COLOR_OPTIONS.map(({ label }) => label), ["灰", "棕", "橙", "黄", "绿", "青", "蓝", "紫", "粉", "红"]);
});

test("custom tag colors override automatic colors, including gray and special property names", () => {
  assert.equal(resolveTagColor("工作", { 工作: "gray" }), "gray");
  assert.equal(resolveTagColor("toString", {}), defaultTagColor("toString"));
  assert.equal(resolveTagColor("__proto__", { ["__proto__"]: "pink" }), "pink");
});
