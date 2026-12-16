import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { displayNavTitle, formatEditedFull, getAncestorIds, type NavNode } from "./types.ts";

export interface TreeEntry {
  node: NavNode;
  children: TreeEntry[];
}

/** 侧栏渐进披露阈值：超大工作区默认只展开前 15 项根页面 / 子页面 */
export const SIDEBAR_ROOT_LIMIT = 15;
export const SIDEBAR_CHILD_LIMIT = 15;

const EMPTY_FOCUS_PATH: ReadonlySet<string> = new Set();

export function resolveTreeFocus(activeId: string | null, focusPath: ReadonlySet<string>, favoriteActive: boolean) {
  if (favoriteActive) return { activeId: null, locatedId: undefined, path: EMPTY_FOCUS_PATH };
  // The first id is the location target, followed by its ancestors.
  const target = focusPath.values().next().value;
  return { activeId, locatedId: target === activeId ? undefined : target, path: focusPath };
}

export function navNodeTooltip(node: NavNode, title: string, nodesById: ReadonlyMap<string, NavNode>): string {
  if (title !== UNTITLED_PAGE_LABEL) return title;
  const parent = node.parentId && node.parentId !== node.id ? nodesById.get(node.parentId) : undefined;
  const edited = formatEditedFull(node.updatedAt, true);
  const created = edited ? "" : formatEditedFull(node.createdAt, true);
  return [title, parent && `上级页面：${displayNavTitle(parent)}`, edited && `更新于 ${edited}`, created && `创建于 ${created}`]
    .filter(Boolean).join(" · ");
}

/** 按 parentId 组树。父节点不在页面列表里的当作根。 */
export function buildTree(nodes: NavNode[]): TreeEntry[] {
  const ids = new Set(nodes.map((node) => node.id));
  const children = new Map<string | null, NavNode[]>();
  for (const n of nodes) {
    const parent = n.parentId && ids.has(n.parentId) ? n.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(n);
    children.set(parent, list);
  }
  const walk = (parent: string | null): TreeEntry[] =>
    (children.get(parent) ?? []).map((node) => ({ node, children: walk(node.id) }));
  return walk(null);
}

export function filterSidebarNodes(
  nodes: NavNode[],
  nodesById: ReadonlyMap<string, NavNode>,
  normalizedFilter: string,
): NavNode[] {
  if (!normalizedFilter) return nodes;
  const keep = new Set<string>();
  for (const node of nodes) {
    if (!displayNavTitle(node).toLocaleLowerCase().includes(normalizedFilter)) continue;
    keep.add(node.id);
    for (const id of getAncestorIds(nodesById, node.id)) keep.add(id);
  }
  return nodes.filter((node) => keep.has(node.id));
}

export function limitTreeEntries(
  entries: TreeEntry[],
  limit: number,
  focusPath: ReadonlySet<string>,
  showAll: boolean,
): TreeEntry[] {
  if (showAll || entries.length <= limit) return entries;
  return entries.filter((entry, index) => index < limit || focusPath.has(entry.node.id));
}
