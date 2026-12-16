import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildTree,
  filterSidebarNodes,
  limitTreeEntries,
  navNodeTooltip,
  SIDEBAR_CHILD_LIMIT,
  SIDEBAR_ROOT_LIMIT,
} from "./sidebar-tree.ts";
import { displayNavTitle, getAncestorIds, type NavNode } from "./types.ts";

const indexNodes = (nodes: NavNode[]) => new Map(nodes.map((node) => [node.id, node]));

test("finds ancestors up to the current space boundary and stops on cycles", () => {
  const byId = indexNodes([
    { id: "root", title: "根页面", parentId: "unavailable" },
    { id: "parent", title: "父页面", parentId: "root" },
    { id: "doc", title: "子页面", parentId: "parent" },
    { id: "a", title: "A", parentId: "b" },
    { id: "b", title: "B", parentId: "a" },
  ]);
  assert.deepEqual(getAncestorIds(byId, "doc"), ["parent", "root"]);
  assert.deepEqual(getAncestorIds(byId, "a"), ["b"]);
  assert.deepEqual(getAncestorIds(byId, "missing"), []);
});

test("adds location or a timestamp to untitled page tooltips", () => {
  const parent = { id: "parent", title: "项目手册" };
  const byId = indexNodes([parent]);
  const tooltip = (node: NavNode) => navNodeTooltip(node, displayNavTitle(node), byId);
  assert.equal(tooltip({ id: "child", title: "  ", parentId: parent.id }), "无标题 · 上级页面：项目手册");
  assert.match(tooltip({ id: "root", title: "无标题", updatedAt: "2026-12-16T01:02:03Z" }), /^无标题 · 更新于 .+:03$/);
  assert.match(tooltip({ id: "root", title: "", createdAt: "2026-12-16T01:02:03Z" }), /^无标题 · 创建于 .+:03$/);
  assert.equal(tooltip({ id: "child", title: "进度", parentId: parent.id }), "进度");
});

test("keeps the active path visible beyond both sidebar limits", () => {
  const nodes: NavNode[] = [
    ...Array.from({ length: SIDEBAR_ROOT_LIMIT }, (_, i) => ({ id: `root-${i}`, title: "页面" })),
    { id: "folder", title: "父页面" },
    ...Array.from({ length: SIDEBAR_CHILD_LIMIT }, (_, i) => ({
      id: `child-${i}`, title: "子页面", parentId: "folder",
    })),
    { id: "active-db", title: "数据库", type: "collection", parentId: "folder" },
  ];
  const tree = buildTree(nodes);
  const focus = new Set(["active-db", ...getAncestorIds(indexNodes(nodes), "active-db")]);
  const visibleRoots = limitTreeEntries(tree, SIDEBAR_ROOT_LIMIT, focus, false);
  const folder = visibleRoots.at(-1)!;
  assert.equal(folder.node.id, "folder");
  assert.equal(visibleRoots.length, SIDEBAR_ROOT_LIMIT + 1);
  const visibleChildren = limitTreeEntries(folder.children, SIDEBAR_CHILD_LIMIT, focus, false);
  assert.equal(visibleChildren.at(-1)?.node.id, "active-db");
  assert.equal(visibleChildren.length, SIDEBAR_CHILD_LIMIT + 1);
});

test("filtering retains nonmatching ancestors and shows all matching children", () => {
  const matchCount = SIDEBAR_CHILD_LIMIT + 3;
  const nodes: NavNode[] = [
    { id: "folder", title: "父页面" },
    { id: "other", title: "其他页面", parentId: "folder" },
    ...Array.from({ length: matchCount }, (_, i) => ({
      id: `match-${i}`, title: `Match ${i}`, parentId: "folder",
    })),
  ];
  const filtered = filterSidebarNodes(nodes, indexNodes(nodes), "match");
  const [folder] = buildTree(filtered);
  assert.equal(folder?.node.id, "folder");
  assert.equal(limitTreeEntries(folder!.children, SIDEBAR_CHILD_LIMIT, new Set(), true).length, matchCount);
  assert.ok(filtered.every((node) => node.id !== "other"));
});


test("showing more makes every remaining sibling accessible at roots and inside folders", () => {
  const roots = Array.from({ length: SIDEBAR_ROOT_LIMIT + 2 }, (_, i) => ({ id: `page-${i}`, title: `页面 ${i}` }));
  const children = Array.from({ length: SIDEBAR_CHILD_LIMIT + 3 }, (_, i) => ({ id: `child-${i}`, parentId: "page-0", title: `子页面 ${i}` }));
  const tree = buildTree([...roots, ...children]);
  const folder = tree[0]!;
  const focus = new Set<string>();
  assert.equal(tree.length - limitTreeEntries(tree, SIDEBAR_ROOT_LIMIT, focus, false).length, 2);
  assert.deepEqual(limitTreeEntries(tree, SIDEBAR_ROOT_LIMIT, focus, true).map(({ node }) => node), roots);
  assert.equal(folder.children.length - limitTreeEntries(folder.children, SIDEBAR_CHILD_LIMIT, focus, false).length, 3);
  assert.deepEqual(limitTreeEntries(folder.children, SIDEBAR_CHILD_LIMIT, focus, true).map(({ node }) => node), children);
});

test("recognizes both current and historic quick-capture page metadata in the tree", () => {
  for (const props of [{ synoCaptureInbox: true }, { captureInbox: true }]) {
    const page = { id: "capture", title: "收集箱", props };
    const byId = indexNodes([page]);
    const title = displayNavTitle(page);
    assert.equal(title, "速记本");
    assert.equal(navNodeTooltip(page, title, byId), "速记本");
    assert.deepEqual(filterSidebarNodes([page], byId, "速记"), [page]);
  }
});
