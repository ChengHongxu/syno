import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAllPages } from "./all-pages.ts";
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

test("combines title and type filters with natural title ordering", () => {
  assert.deepEqual(selectAllPages(pages, " PROJECT ", "all", "title").map((page) => page.id), ["db", "doc"]);
  assert.deepEqual(selectAllPages(pages, "project", "doc", "title").map((page) => page.id), ["doc"]);
  assert.deepEqual(selectAllPages(pages, "project", "collection", "title").map((page) => page.id), ["db"]);
  assert.deepEqual(selectAllPages(pages, "无标题", "doc", "title").map((page) => page.id), ["untitled"]);
});
