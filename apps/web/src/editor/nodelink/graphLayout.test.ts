import assert from "node:assert/strict";
import test from "node:test";
import { appendOrphanRings, computeFitView, computeGraphLayout, graphLabelHubs, isOrphan, NODE_HALO, placeGraphLabels, shouldShowLabel } from "./graphLayout.ts";
import type { GraphLayoutEdge, GraphLayoutNode, GraphPosition } from "./graphLayout.ts";

function makeGraph(count: number, coreCount: number, pairs: Iterable<readonly [number, number]>) {
  const nodes: GraphLayoutNode[] = Array.from({ length: count }, (_, index) => ({ id: `page-${index}`, degree: 0 }));
  const edges: GraphLayoutEdge[] = [];
  for (const [src, dst] of pairs) {
    nodes[src]!.degree++;
    nodes[dst]!.degree++;
    edges.push({ srcNode: nodes[src]!.id, dstNode: nodes[dst]!.id });
  }
  assert.equal(nodes.filter((node) => node.degree > 0).length, coreCount);
  return { nodes, edges };
}

function assertNoCollisions(nodes: readonly GraphPosition[], gap = 0) {
  for (const [index, a] of nodes.entries()) {
    for (const b of nodes.slice(index + 1)) {
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r + gap, "node circles must be separated");
    }
  }
}

function assertFit(nodes: readonly GraphPosition[], width: number, height: number) {
  const { tx, ty, scale } = computeFitView(nodes, width, height);
  assert.ok(Number.isFinite(scale) && scale > 0);
  for (const { x, y, r } of nodes) {
    assert.ok(tx + (x - r) * scale > 0);
    assert.ok(tx + (x + r) * scale < width);
    assert.ok(ty + (y - r) * scale > 0);
    assert.ok(ty + (y + r) * scale < height);
  }
}

const ringLinks = Array.from({ length: 30 }, (_, index) => [index, (index + 1) % 30] as const);
const { nodes, edges } = makeGraph(150, 30, [...ringLinks, [0, 7], [0, 15], [0, 20]]);

test("hides 120 orphans by default and fits the core without clipping or overlapping nodes", () => {
  const core = computeGraphLayout(nodes, edges, { centerNodeId: "page-0" });
  assert.equal(core.length, 30);
  assert.ok(core.every((node) => node.degree > 0));
  assert.deepEqual(core.find((node) => node.id === "page-0"), { ...nodes[0], x: 0, y: 0, r: 7 + Math.sqrt(5) * 2.4 });
  assertNoCollisions(core, 16);
  assertFit(core, 880, 520);
  assertFit(core, 320, 480);
});

test("lays out all 120 orphans on spaced outer rings without moving the core", () => {
  const core = computeGraphLayout(nodes, edges, { showOrphans: false });
  const orphansOnly = nodes.filter((node) => isOrphan(node));
  const full = appendOrphanRings(core, orphansOnly);
  assert.equal(core.length, 30);
  assert.equal(full.length, 150);
  for (const [index, node] of core.entries()) assert.equal(full[index], node);
  assert.deepEqual(full, computeGraphLayout(nodes, edges, { showOrphans: true }));
  assert.deepEqual(full, appendOrphanRings(core, orphansOnly.toReversed()));
  const orphans = full.slice(core.length);
  const coreExtent = Math.max(...core.map(({ x, y, r }) => Math.hypot(x, y) + r));
  assert.ok(orphans.every(({ x, y, r }) => Math.hypot(x, y) - r > coreExtent));
  assert.ok(new Set(orphans.map(({ x, y }) => Math.round(Math.hypot(x, y)))).size > 1);
  assertNoCollisions(full, 16);
  assertNoCollisions(orphans, 55);
  assertFit(full, 880, 520);
  assertFit(full, 320, 480);
});

test("keeps an isolated center and lays out graphs whose other nodes are all isolated", () => {
  const disconnected = nodes.map((node) => ({ ...node, degree: 0 }));
  const core = computeGraphLayout(disconnected, [], { centerNodeId: "page-9" });
  assert.deepEqual(core, [{ id: "page-9", degree: 0, x: 0, y: 0, r: 12 }]);
  const full = computeGraphLayout(disconnected, [], { showOrphans: true });
  assert.equal(full.length, 150);
  assertNoCollisions(full);
  assertFit(full, 640, 360);
  assert.deepEqual(computeGraphLayout(disconnected, []), []);
});

test("separates node radii in a dense graph and gives deterministic positions for shuffled input", () => {
  const size = 45;
  const pairs = Array.from({ length: size }, (_, i) =>
    Array.from({ length: i }, (_, j) => [i, j] as const)).flat();
  const dense = makeGraph(size, size, pairs);
  const options = { centerNodeId: "page-10", showOrphans: true };
  const first = computeGraphLayout(dense.nodes, dense.edges, options);
  assertNoCollisions(first, 16);
  assert.deepEqual(computeGraphLayout(dense.nodes, dense.edges, options), first);
  assert.deepEqual(computeGraphLayout(dense.nodes.toReversed(), dense.edges.toReversed(), options), first);
});

test("separates every circle at the graph limit even when all 300 nodes are connected to each other", () => {
  const size = 300;
  const pairs = Array.from({ length: size }, (_, i) =>
    Array.from({ length: i }, (_, j) => [i, j] as const)).flat();
  const { nodes, edges } = makeGraph(size, size, pairs);
  const centerNodeId = "page-10";
  const dense = computeGraphLayout(nodes, edges, { centerNodeId });
  const anchor = dense.find((node) => node.id === centerNodeId);
  assert.equal(anchor?.x, 0);
  assert.equal(anchor?.y, 0);
  assertNoCollisions(dense, 16);
});

test("fits the true circle bounds of a translated graph in wide, narrow and tiny viewports", () => {
  const points = [{ x: -1200, y: 800, r: 25 }, { x: 3500, y: 950, r: 8 }];
  assertFit(points, 1000, 260);
  assertFit(points, 120, 640);
  assertFit(points, 2, 5);
  const view = computeFitView(points, 1000, 260);
  assert.ok(Math.abs(view.tx + (-1200 - 25) * view.scale - 36) < 1e-9);
  assert.ok(Math.abs(view.tx + (3500 + 8) * view.scale - (1000 - 36)) < 1e-9);
  assert.deepEqual(computeFitView([], 100, 80), { scale: 1, tx: 50, ty: 40 });
  assert.deepEqual(computeFitView(points, 0, 0), { scale: 1, tx: 0, ty: 0 });
  const single = [{ x: 720, y: 15, r: 7 }];
  assertFit(single, 1920, 1080);
  assert.equal(computeFitView(single, 1920, 1080).scale, 1.25);
});

test("reveals contextual labels at any zoom, hubs at medium zoom and other labels above the threshold", () => {
  assert.equal(shouldShowLabel({ scale: 0.5, degree: 6 }), false);
  assert.equal(shouldShowLabel({ scale: 0.4, degree: 2, isHub: true }), true);
  for (const flag of ["isCenter", "isFocused", "isNeighbor", "isSearchMatch"]) {
    assert.equal(shouldShowLabel({ scale: 0.2, degree: 0, [flag]: true }), true);
  }
  assert.equal(shouldShowLabel({ scale: 0.65, degree: 4 }), true);
  assert.equal(shouldShowLabel({ scale: 0.65, degree: 3 }), false);
  assert.equal(shouldShowLabel({ scale: 1.64, degree: 0 }), false);
  assert.equal(shouldShowLabel({ scale: 1.65, degree: 0 }), true);
});


test("labels the highest-degree nodes in a fitted 40–60% view with sparse connections", () => {
  const core = computeGraphLayout(nodes.map((node, index) => ({ ...node, title: `页面 ${index}` })), edges);
  const hubs = graphLabelHubs(core);
  assert.equal(hubs.size, 8);
  assert.equal([...hubs][0], "page-0");
  assert.deepEqual([...graphLabelHubs(core.toReversed())], [...hubs]);
  assert.equal(graphLabelHubs(nodes.filter((node) => isOrphan(node))).size, 0);

  const width = 610;
  const height = 525;
  const fit = computeFitView(core, width, height);
  assert.ok(0.4 <= fit.scale && fit.scale <= 0.6, `fit scale was ${fit.scale}`);
  const labels = placeGraphLabels(core, fit, width, height, (node) =>
    shouldShowLabel({ scale: fit.scale, degree: node.degree, isHub: hubs.has(node.id) }) ? 0 : Infinity);
  assert.equal(labels[0]?.id, "page-0");
  assert.ok(labels.length > 1 && labels.length <= hubs.size);
  for (const [index, label] of labels.entries()) {
    for (const other of labels.slice(index + 1)) {
      assert.ok(label.right <= other.left || label.left >= other.right || label.bottom <= other.top || label.top >= other.bottom);
    }
  }
});

test("keeps labels clear of non-candidate circles, including a circle clipped by the viewport", () => {
  const nodes = [
    { id: "match", title: "知识图谱", degree: 0, x: 26, y: 100, r: 7 },
    { id: "blocker", title: "未命中", degree: 0, x: -4, y: 140, r: 7 },
  ];
  const view = { scale: 1, tx: 0, ty: 0 };
  const rank = ({ id }: { id: string }) => id === "match" ? 0 : Infinity;
  const alone = placeGraphLabels(nodes.slice(0, 1), view, 240, 240, rank);
  assert.ok(alone[0]!.y > 100);
  const withBlocker = placeGraphLabels(nodes, view, 240, 240, rank);
  assert.equal(withBlocker.length, 1);
  assert.ok(withBlocker[0]!.y < 100);
});

test("nudges a zoomed-out hub label clear of nearby nodes on a narrow canvas", () => {
  const nodes = [
    { id: "hub", title: "目标 C", degree: 4, x: 500, y: 500, r: 7 },
    { id: "below", title: "下", degree: 1, x: 390, y: 580, r: 7 },
    { id: "above", title: "上", degree: 1, x: 500, y: 420, r: 7 },
    { id: "left", title: "左", degree: 1, x: 330, y: 500, r: 7 },
    { id: "right", title: "右", degree: 1, x: 670, y: 500, r: 7 },
  ];
  const labels = placeGraphLabels(nodes, { scale: 0.2, tx: 0, ty: 0 }, 230, 200,
    (node) => node.id === "hub" ? 0 : Infinity);
  assert.equal(labels[0]?.text, "目标 C");
  assert.ok(labels[0]!.x > 100 && labels[0]!.y > 100);
  assert.ok(labels[0]!.left > 78 + (7 + NODE_HALO) * 0.2 + 1);
});

test("keeps extra room for the labels' paint strokes and places search labels first", () => {
  const nodes = [
    { id: "secondary", title: "知识图谱", degree: 8, x: 100, y: 100, r: 7 },
    { id: "match", title: "知识图谱", degree: 0, x: 160, y: 100, r: 7 },
  ];
  const labels = placeGraphLabels(nodes, { scale: 1, tx: 0, ty: 0 }, 260, 240,
    (node) => node.id === "match" ? 0 : 1);
  assert.deepEqual(labels.map(({ id }) => id), ["match", "secondary"]);
  assert.ok(labels[0]!.top > 100);
  assert.ok(labels[1]!.bottom < 100);
});

test("keeps a common-title search clear of every circle and other labels with 120 shown orphans", () => {
  const full = computeGraphLayout(nodes.map((node) => ({ ...node, title: `共同标题 · ${node.id}` })), edges,
    { centerNodeId: "page-0", showOrphans: true });
  const width = 1280;
  const height = 650;
  const view = computeFitView(full, width, height);
  const labels = placeGraphLabels(full, view, width, height, () => 0);
  assert.ok(labels.length > 10 && labels.length < full.length);
  for (const [index, label] of labels.entries()) {
    for (const node of full) {
      const x = node.x * view.scale + view.tx;
      const y = node.y * view.scale + view.ty;
      const radius = (node.r + NODE_HALO) * view.scale + 1;
      assert.ok(label.right <= x - radius || label.left >= x + radius || label.bottom <= y - radius || label.top >= y + radius);
    }
    for (const other of labels.slice(index + 1)) {
      assert.ok(label.right <= other.left || label.left >= other.right || label.bottom <= other.top || label.top >= other.bottom);
    }
  }
});
