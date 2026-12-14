import assert from "node:assert/strict";
import { test } from "node:test";
import { rankPageTags, selectAllPages } from "./all-pages.ts";
import type { NavNode } from "./shell/types.ts";

const pages: NavNode[] = [
  { id: "doc", title: "Project 10", type: "doc", updatedAt: "2026-01-01T00:00:00.000Z" },
  { id: "db", title: "Project 2", type: "collection", updatedAt: "2026-02-01T00:00:00.000Z" },
  { id: "untitled", title: "" },
];

test("sorts by recent edits and keeps dates with missing metadata at the end", () => {
  assert.deepEqual(selectAllPages(pages, "", "all", "updatedAt").map((page) => page.id), ["db", "doc", "untitled"]);
  assert.deepEqual(pages.map((page) => page.id), ["doc", "db", "untitled"]);
});

test("requires all selected tags, including inherited tags, and counts each tag once per page", () => {
  const tagged: NavNode[] = [
    { ...pages[0]!, spaceId: "team", props: { tags: ["#工作", "idea"] } },
    { ...pages[1]!, spaceId: "team", tags: ["生活"] },
    { ...pages[2]!, tags: ["idea"] },
  ];
  const defaults = new Map([["team", ["工作", "读书"]]]);
  assert.deepEqual(selectAllPages(tagged, "project", "all", "title", ["读书", "idea"], defaults).map(({ id }) => id), ["doc"]);
  assert.deepEqual(selectAllPages(tagged, "", "all", "title", ["生活", "idea"], defaults), []);
  const ranked = rankPageTags(tagged, defaults);
  assert.deepEqual(new Set(ranked.slice(0, 3)), new Set(["工作", "读书", "idea"]));
  assert.equal(ranked.at(-1), "生活");
});

test("combines title and type filters with natural title ordering", () => {
  assert.deepEqual(selectAllPages(pages, " PROJECT ", "all", "title").map((page) => page.id), ["db", "doc"]);
  assert.deepEqual(selectAllPages(pages, "project", "doc", "title").map((page) => page.id), ["doc"]);
  assert.deepEqual(selectAllPages(pages, "project", "collection", "title").map((page) => page.id), ["db"]);
  assert.deepEqual(selectAllPages(pages, "无标题", "doc", "title").map((page) => page.id), ["untitled"]);
});
