import assert from "node:assert/strict";
import { test } from "node:test";
import { buildHomeLibrary, homeCardExcerpt, homeLibraryRows } from "./home-library.ts";
import type { NavNode } from "./shell/types.ts";

const spaces = new Map([["vault", "MyVault"], ["notes", "笔记"]]);
const defaultOptions = { view: "all", spaceId: null, query: "", expanded: new Set<string>() } as const;
const nodes: NavNode[] = [
  { id: "root", title: " 项目 ", spaceId: "vault", updatedAt: "2026-12-10T00:00:00Z" },
  { id: "child", title: "路线图", parentId: "root", spaceId: "vault", updatedAt: "2026-12-11T00:00:00Z" },
  { id: "grandchild", title: "Q4 Review", parentId: "child", spaceId: "vault", props: { favorite: true }, updatedAt: "2026-12-12T00:00:00Z" },
  { id: "database", title: "项目数据库", type: "collection", spaceId: "vault", props: { favorite: true }, updatedAt: "2026-12-14T00:00:00Z" },
  { id: "blank", title: "", spaceId: "notes", updatedAt: "2026-12-15T00:00:00Z" },
  { id: "capture", title: "收集箱", props: { synoCaptureInbox: true }, updatedAt: "2026-12-13T00:00:00Z" },
  { id: "orphan", title: "旧页面", parentId: "missing", spaceId: "notes" },
  { id: "different-space", title: "Q4 Review", parentId: "root", spaceId: "notes" },
  { id: "hidden", title: "受限空间", spaceId: "hidden-space" },
  { id: "record", title: "数据库记录", parentId: "database", spaceId: "vault", type: "record" },
];
const library = buildHomeLibrary(nodes, [], spaces, "notes");

const keys = (rows: ReturnType<typeof homeLibraryRows>) => rows.map(({ node }) => node.id);

test("merges recent excerpts without replacing sidebar metadata and accepts recent-only pages", () => {
  const indexed = buildHomeLibrary(nodes, [
    { id: "child", title: "旧标题", spaceId: "notes", props: { favorite: true }, excerpt: "  第一行\n 第二行 " },
    { id: "new", title: "新页面", spaceId: "vault", updatedAt: "2026-12-16T00:00:00Z" },
  ], spaces, "notes");
  const child = indexed.nodesById.get("child")!;
  assert.equal(child.title, "路线图");
  assert.equal(child.parentId, "root");
  assert.equal(child.spaceId, "vault");
  assert.equal(homeCardExcerpt(child), "第一行 第二行");
  assert.equal(homeLibraryRows(indexed, { ...defaultOptions, view: "recent" })[0]?.node.id, "new");
  assert.deepEqual(keys(homeLibraryRows(indexed, { ...defaultOptions, view: "favorites" })), ["database", "grandchild"]);
  assert.equal(indexed.nodesById.size, 9);
});

test("collapses children by default and preserves sidebar sibling order when expanded", () => {
  const compact = homeLibraryRows(library, defaultOptions);
  assert.deepEqual(keys(compact), ["root", "database", "blank", "capture", "orphan", "different-space"]);
  assert.equal(compact[0]?.expanded, false);
  assert.equal(compact[1]?.expanded, undefined);

  const expanded = homeLibraryRows(library, { ...defaultOptions, spaceId: "vault", expanded: new Set(["root", "child"]) });
  assert.deepEqual(expanded.map(({ node, depth, expanded }) => [node.id, depth, expanded]), [
    ["root", 0, true], ["child", 1, true], ["grandchild", 2, undefined], ["database", 0, undefined],
  ]);
  assert.deepEqual(keys(homeLibraryRows(library, { ...defaultOptions, spaceId: "vault", expanded: new Set(["child"]) })),
    ["root", "database"]);
});

test("searches displayed titles and flattens matching descendants with same-space ancestor paths", () => {
  const rows = homeLibraryRows(library, { ...defaultOptions, query: " ｑ４ ReVIEW " });
  assert.deepEqual(rows.map(({ node, depth, expanded, parentPath }) => [node.id, depth, expanded, parentPath]), [
    ["grandchild", 0, undefined, "项目 / 路线图"], ["different-space", 0, undefined, undefined],
  ]);
  assert.deepEqual(keys(homeLibraryRows(library, { ...defaultOptions, query: "速记本", spaceId: "notes" })), ["capture"]);
  assert.deepEqual(keys(homeLibraryRows(library, { ...defaultOptions, query: "速记本", spaceId: "vault" })), []);
  assert.deepEqual(keys(homeLibraryRows(library, { ...defaultOptions, query: "无标题" })), ["blank"]);
  assert.deepEqual(keys(homeLibraryRows(library, { ...defaultOptions, query: "项目 / 路线图" })), []);
});

test("combines favorites and recents with space scope and title search", () => {
  const favorites = homeLibraryRows(library, { ...defaultOptions, view: "favorites", query: "review" });
  assert.deepEqual(keys(favorites), ["grandchild"]);
  assert.equal(favorites[0]?.favorite, true);
  const recent = homeLibraryRows(library, { ...defaultOptions, view: "recent", spaceId: "notes" });
  assert.deepEqual(keys(recent), ["capture", "orphan", "different-space"]);
});

test("limits the recent overview while allowing searches beyond the first twelve entries", () => {
  const pages = Array.from({ length: 30 }, (_, i) => ({ id: `page${i}`, title: `页面 ${i}`, spaceId: "vault" }));
  const indexed = buildHomeLibrary(pages, [], spaces, "vault");
  const recentOptions = { ...defaultOptions, view: "recent" } as const;
  assert.equal(homeLibraryRows(indexed, recentOptions).length, 12);
  assert.equal(homeLibraryRows(indexed, defaultOptions).length, 30);
  assert.deepEqual(keys(homeLibraryRows(indexed, { ...recentOptions, query: "29" })), ["page29"]);
});
