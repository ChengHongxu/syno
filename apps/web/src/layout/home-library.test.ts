import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildHomeLibrary, homeCardExcerpt, homeLibraryRows, readHomeRecentLayout, writeHomeRecentLayout,
} from "./home-library.ts";
import type { NavNode } from "./shell/types.ts";

const recentLayoutKey = "syno.home.recentLayout";

test("stores both recent layouts and falls back to list for missing or invalid values", (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  const entries = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
    },
  });
  assert.equal(readHomeRecentLayout(), "list");
  writeHomeRecentLayout("cards");
  assert.equal(entries.get(recentLayoutKey), "cards");
  assert.equal(readHomeRecentLayout(), "cards");
  writeHomeRecentLayout("list");
  assert.equal(entries.get(recentLayoutKey), "list");
  assert.equal(readHomeRecentLayout(), "list");
  entries.set(recentLayoutKey, "favorites");
  assert.equal(readHomeRecentLayout(), "list");
});

test("recent layout tolerates missing or inaccessible localStorage", (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  Reflect.deleteProperty(globalThis, "localStorage");
  assert.equal(readHomeRecentLayout(), "list");
  assert.doesNotThrow(() => writeHomeRecentLayout("cards"));

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { throw new Error("Storage access denied"); },
  });
  assert.equal(readHomeRecentLayout(), "list");
  assert.doesNotThrow(() => writeHomeRecentLayout("cards"));
});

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

test("promotes a self-parented page while retaining its children", () => {
  const self = { id: "self", title: "自环", parentId: "self", spaceId: "vault" };
  const child = { id: "self-child", title: "子页", parentId: self.id, spaceId: "vault" };
  const indexed = buildHomeLibrary([self, child], [], spaces, "vault");
  assert.deepEqual(keys(homeLibraryRows(indexed, defaultOptions)), ["self"]);
  const expanded = homeLibraryRows(indexed, { ...defaultOptions, expanded: new Set([self.id]) });
  assert.deepEqual(expanded.map(({ node, depth }) => [node.id, depth]), [["self", 0], ["self-child", 1]]);
  assert.equal(self.parentId, "self");
});

test("breaks one edge in a two-page cycle reached through a descendant", () => {
  const pages: NavNode[] = [
    { id: "leaf", title: "挂在环下的页面", parentId: "cycle-b", spaceId: "vault" },
    { id: "cycle-a", title: "环 A", parentId: "cycle-b", spaceId: "vault" },
    { id: "cycle-b", title: "环 B", parentId: "cycle-a", spaceId: "vault" },
    { id: "another-leaf", title: "环 A 子页", parentId: "cycle-a", spaceId: "vault" },
  ];
  const indexed = buildHomeLibrary(pages, [], spaces, "vault");
  const expanded = homeLibraryRows(indexed, { ...defaultOptions, expanded: new Set(["cycle-a", "cycle-b"]) });
  assert.deepEqual(expanded.map(({ node, depth }) => [node.id, depth]), [
    ["cycle-b", 0], ["leaf", 1], ["cycle-a", 1], ["another-leaf", 2],
  ]);
  assert.equal(homeLibraryRows(indexed, { ...defaultOptions, query: "环 a 子页" })[0]?.parentPath, "环 B / 环 A");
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
