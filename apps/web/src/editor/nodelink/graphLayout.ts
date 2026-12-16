export interface GraphLayoutNode {
  id: string;
  degree: number;
}

export interface GraphLayoutEdge {
  srcNode: string;
  dstNode: string;
}

export interface GraphPosition {
  x: number;
  y: number;
  r: number;
}

export interface GraphView {
  scale: number;
  tx: number;
  ty: number;
}

interface LayoutOptions {
  centerNodeId?: string | null;
  showOrphans?: boolean;
}

const LINK_DISTANCE = 76;
const COLLISION_GAP = 20;
const ORPHAN_SPACING = 72;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
export const NODE_HALO = 8;
const LABEL_STROKE_PADDING = 3;
const LABEL_HALF_HEIGHT = 8 + LABEL_STROKE_PADDING;
const LABEL_NEARBY_OFFSET = 16;

function compareId(a: GraphLayoutNode, b: GraphLayoutNode) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function isOrphan(node: GraphLayoutNode, centerNodeId?: string | null): boolean {
  return node.degree === 0 && node.id !== centerNodeId;
}

function solveForces(nodes: GraphPosition[], links: readonly [number, number][], anchor: number) {
  const iterations = Math.min(120, 64 + nodes.length);
  const dx = new Float64Array(nodes.length);
  const dy = new Float64Array(nodes.length);

  for (let iteration = 0; iteration < iterations; iteration++) {
    const temperature = LINK_DISTANCE * 0.42 * (1 - iteration / iterations);
    dx.fill(0);
    dy.fill(0);

    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j]!;
        const x = a.x - b.x;
        const y = a.y - b.y;
        const distanceSquared = x * x + y * y;
        const force = LINK_DISTANCE ** 2 / Math.max(0.01, distanceSquared);
        dx[i]! += x * force;
        dy[i]! += y * force;
        dx[j]! -= x * force;
        dy[j]! -= y * force;
      }
    }

    for (const [i, j] of links) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      const x = a.x - b.x;
      const y = a.y - b.y;
      const force = Math.hypot(x, y) / LINK_DISTANCE;
      dx[i]! -= x * force;
      dy[i]! -= y * force;
      dx[j]! += x * force;
      dy[j]! += y * force;
    }

    for (let i = 0; i < nodes.length; i++) {
      if (i === anchor) continue;
      const node = nodes[i]!;
      const x = dx[i]! - node.x * 0.3;
      const y = dy[i]! - node.y * 0.3;
      const step = Math.min(1, temperature / Math.max(0.01, Math.hypot(x, y)));
      node.x += x * step;
      node.y += y * step;
    }
  }
}

function finishCollisionSeparation(nodes: GraphPosition[], anchor: number) {
  const placed = anchor < 0 ? [] : [nodes[anchor]!];
  for (const [index, node] of nodes.entries()) {
    if (index === anchor) continue;
    const intervals: Array<[number, number]> = [];
    for (const other of placed) {
      const distance = node.r + other.r + COLLISION_GAP + 0.001;
      const dy = node.y - other.y;
      if (Math.abs(dy) >= distance) continue;
      const dx = Math.sqrt(distance * distance - dy * dy);
      intervals.push([other.x - dx, other.x + dx]);
    }
    intervals.sort(([a], [b]) => a - b);

    // Merge the forbidden x intervals at this y and move to the nearest free point.
    let low = Infinity;
    let high = -Infinity;
    for (const [left, right] of intervals) {
      if (left > high) {
        if (low < node.x && node.x < high) break;
        low = left;
      }
      high = Math.max(high, right);
    }
    if (low < node.x && node.x < high) {
      node.x = node.x - low <= high - node.x ? low : high;
    }
    placed.push(node);
  }
}

function separateCollisions(nodes: GraphPosition[], anchor: number) {
  for (let pass = 0; pass < 48; pass++) {
    let settled = true;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j]!;
        const x = a.x - b.x;
        const y = a.y - b.y;
        const distanceSquared = x * x + y * y;
        const minimum = a.r + b.r + COLLISION_GAP;
        if (distanceSquared > (minimum - 0.001) ** 2) continue;
        settled = false;
        const distance = Math.sqrt(distanceSquared);
        const strength = distance === 0 ? 0 : minimum / distance - 1;
        const pushX = distance === 0 ? minimum : x * strength;
        const pushY = y * strength;
        const shareA = i === anchor ? 0 : j === anchor ? 1 : 0.5;
        a.x += pushX * shareA;
        a.y += pushY * shareA;
        b.x -= pushX * (1 - shareA);
        b.y -= pushY * (1 - shareA);
      }
    }
    if (settled) return;
  }
  finishCollisionSeparation(nodes, anchor);
}

/** Lay out the connected subgraph once in world coordinates, then add optional outer rings. */
export function computeGraphLayout<Node extends GraphLayoutNode>(
  nodes: readonly Node[],
  edges: readonly GraphLayoutEdge[],
  { centerNodeId, showOrphans = false }: LayoutOptions = {},
): Array<Node & GraphPosition> {
  const core = nodes.filter((node) => !isOrphan(node, centerNodeId)).sort(compareId);
  const anchor = core.findIndex((node) => node.id === centerNodeId);
  const positioned = core.map((node, index) => {
    const initialRadius = index === anchor || core.length === 1 ? 0 : 36 * Math.sqrt(index + 1);
    const angle = index * GOLDEN_ANGLE;
    return {
      ...node,
      x: Math.cos(angle) * initialRadius,
      y: Math.sin(angle) * initialRadius,
      r: Math.min(18, Math.max(index === anchor ? 12 : 7, 7 + Math.sqrt(node.degree) * 2.4)),
    };
  });

  const indexById = new Map(core.map((node, index) => [node.id, index]));
  const links: Array<[number, number]> = [];
  const seen = new Set<number>();
  for (const edge of edges) {
    const src = indexById.get(edge.srcNode);
    const dst = indexById.get(edge.dstNode);
    if (src === undefined || dst === undefined || src === dst) continue;
    const a = Math.min(src, dst);
    const b = Math.max(src, dst);
    const key = a * core.length + b;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push([a, b]);
  }
  links.sort(([a, b], [c, d]) => a - c || b - d);
  solveForces(positioned, links, anchor);
  separateCollisions(positioned, anchor);

  return showOrphans ? appendOrphanRings(positioned, nodes.filter((node) => isOrphan(node, centerNodeId))) : positioned;
}

/** Keep the solved core positions and add independent rings around their extent. */
export function appendOrphanRings<Node extends GraphLayoutNode>(
  core: readonly (Node & GraphPosition)[],
  orphans: readonly Node[],
): Array<Node & GraphPosition> {
  const positioned = [...core];
  const ordered = [...orphans].sort(compareId);
  const coreRadius = core.reduce((extent, node) => Math.max(extent, Math.hypot(node.x, node.y) + node.r), 0);
  let radius = coreRadius + ORPHAN_SPACING;
  let start = 0;
  for (let ring = 0; start < ordered.length; ring++) {
    // Adjacent points must be a full spacing apart along the chord.
    const capacity = Math.floor(Math.PI / Math.asin(ORPHAN_SPACING / (2 * radius)));
    const count = Math.min(capacity, ordered.length - start);
    for (let index = 0; index < count; index++) {
      const angle = (2 * index + (ring % 2)) * Math.PI / count - Math.PI / 2;
      positioned.push({ ...ordered[start + index]!, x: radius * Math.cos(angle), y: radius * Math.sin(angle), r: 7 });
    }
    start += count;
    radius += ORPHAN_SPACING;
  }
  return positioned;
}

export function computeFitView(
  nodes: readonly GraphPosition[],
  width: number,
  height: number,
  padding = 36,
): GraphView {
  if (nodes.length === 0 || width <= 0 || height <= 0) {
    return { scale: 1, tx: Math.max(0, width) / 2, ty: Math.max(0, height) / 2 };
  }

  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const { x, y, r } of nodes) {
    left = Math.min(left, x - r);
    right = Math.max(right, x + r);
    top = Math.min(top, y - r);
    bottom = Math.max(bottom, y + r);
  }

  const inset = Math.max(0, Math.min(padding, width / 4, height / 4));
  const scale = Math.min(1.25, (width - 2 * inset) / (right - left), (height - 2 * inset) / (bottom - top));
  return { scale, tx: width / 2 - (left + right) / 2 * scale, ty: height / 2 - (top + bottom) / 2 * scale };
}

export function graphLabelHubs(nodes: readonly GraphLayoutNode[]): ReadonlySet<string> {
  const top = nodes.filter(({ degree }) => degree > 0)
    .sort((a, b) => b.degree - a.degree || compareId(a, b))
    .slice(0, 8);
  return new Set(top.map(({ id }) => id));
}

export function shouldShowLabel({ scale, degree, isHub, isCenter, isFocused, isNeighbor, isSearchMatch }: {
  scale: number;
  degree: number;
  isHub?: boolean;
  isCenter?: boolean;
  isFocused?: boolean;
  isNeighbor?: boolean;
  isSearchMatch?: boolean;
}): boolean {
  return Boolean(isCenter || isFocused || isNeighbor || isSearchMatch || isHub || scale >= 1.65 || (scale >= 0.65 && degree >= 4));
}

interface Rectangle {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface GraphLabel extends Rectangle {
  id: string;
  text: string;
  x: number;
  y: number;
}

function overlaps(a: Rectangle, b: Rectangle) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/** Reserve the painted bounds of every in-view node and choose label positions in screen pixels. */
export function placeGraphLabels<Node extends GraphLayoutNode & GraphPosition & { title: string }>(
  nodes: readonly Node[],
  view: GraphView,
  width: number,
  height: number,
  priority: (node: Node) => number,
): GraphLabel[] {
  const viewport = { left: 0, top: 0, right: width, bottom: height };
  const visible = nodes.map((node) => {
    const x = node.x * view.scale + view.tx;
    const y = node.y * view.scale + view.ty;
    // Include the outer focus ring and its non-scaling stroke.
    const radius = (node.r + NODE_HALO) * view.scale + 1;
    return { node, x, y, radius, left: x - radius, right: x + radius, top: y - radius, bottom: y + radius };
  }).filter((bounds) => overlaps(bounds, viewport));
  const candidates = visible.map((item) => ({ ...item, rank: priority(item.node) }))
    .filter(({ rank, x, y }) => rank < Infinity && x >= 0 && x <= width && y >= 0 && y <= height)
    .sort((a, b) => a.rank - b.rank || b.node.degree - a.node.degree);
  const placed: GraphLabel[] = [];
  for (const { node, x, y, radius } of candidates) {
    const characters = Array.from(node.title);
    const text = characters.length > 12 ? `${characters.slice(0, 11).join("")}…` : node.title;
    // Budget a full-width glyph for CJK and a narrower one for basic Latin, plus the paper stroke.
    const halfWidth = Array.from(text).reduce((width, char) => width + (/[a-z0-9 ]/i.test(char) ? 6 : 7), LABEL_STROKE_PADDING);
    if (halfWidth * 2 > width) continue;
    const fitX = (target: number) => Math.max(halfWidth, Math.min(width - halfWidth, target));
    const labelX = fitX(x);
    const verticalOffset = radius + LABEL_HALF_HEIGHT + 1;
    const horizontalOffset = radius + halfWidth + 1;
    const anchors = [
      [labelX, y + verticalOffset], [labelX, y - verticalOffset],
      [x + horizontalOffset, y], [x - horizontalOffset, y],
      [fitX(x + LABEL_NEARBY_OFFSET), y + verticalOffset], [fitX(x - LABEL_NEARBY_OFFSET), y + verticalOffset],
      [fitX(x + LABEL_NEARBY_OFFSET), y - verticalOffset], [fitX(x - LABEL_NEARBY_OFFSET), y - verticalOffset],
      [labelX, y + verticalOffset + LABEL_NEARBY_OFFSET], [labelX, y - verticalOffset - LABEL_NEARBY_OFFSET],
      [x + horizontalOffset + LABEL_NEARBY_OFFSET, y], [x - horizontalOffset - LABEL_NEARBY_OFFSET, y],
    ] as const;
    for (const [labelX, labelY] of anchors) {
      const label = {
        id: node.id, text, x: labelX, y: labelY,
        left: labelX - halfWidth, right: labelX + halfWidth,
        top: labelY - LABEL_HALF_HEIGHT, bottom: labelY + LABEL_HALF_HEIGHT,
      };
      if (label.left < 0 || label.right > width || label.top < 0 || label.bottom > height) continue;
      if (visible.some((bounds) => overlaps(label, bounds)) || placed.some((other) => overlaps(label, other))) continue;
      placed.push(label);
      break;
    }
  }
  return placed;
}
