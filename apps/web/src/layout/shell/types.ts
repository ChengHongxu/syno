import type { MarkdownWarning } from "@syno/editor";
import type { SettingsTab } from "../../settings/WorkspaceSettingsModal.tsx";
import type { ShareAnchorRect, ShareModalInitialTab } from "../../share/ShareModal.tsx";

export interface NavNode {
  id: string;
  spaceId?: string;
  title: string;
  type?: string;
  parentId?: string | null;
  reviewState?: string;
  excerpt?: string;
  props?: Record<string, unknown>;
  updatedAt?: string;
}

export interface SpaceRow {
  id: string;
  name: string;
}

/** 顶栏下方的提示：一句结论，必要时附逐条明细和修改建议 */
export interface Notice {
  title: string;
  items?: string[];
  hint?: string;
}

export interface TreeEntry {
  node: NavNode;
  children: TreeEntry[];
}

export type DropZone = "before" | "inside" | "after";

export interface DropTarget {
  nodeId: string;
  zone: DropZone;
}

export interface RowMenuState {
  nodeId: string;
  renaming: boolean;
}

export type RightPanelKind = "audit" | "comments" | "revisions" | null;

export interface SettingsState {
  open: boolean;
  tab: SettingsTab;
  object: string | null;
  principalId: string | null;
}

export interface NodePermTarget {
  nodeId: string;
  tab?: "node" | "blocks";
}

export interface ShareTarget {
  nodeId: string | null;
  spaceId: string;
  tab?: ShareModalInitialTab;
  anchorRect?: ShareAnchorRect | null;
}

/** node.list 单页上限。侧栏翻页取全，见 refreshNodes */
export const NODE_PAGE = 200;
/** 侧栏渐进披露阈值：超大工作区默认只展开前 15 项根页面 / 子页面 */
export const SIDEBAR_ROOT_LIMIT = 15;
export const SIDEBAR_CHILD_LIMIT = 15;
/** 提示里最多列这么多条明细，其余合并成「等 N 项」 */
export const NOTICE_ITEMS = 8;
/** 窄屏断点，与 Shell.module.css 末尾的 @media 一致 */
export const NARROW = "(max-width: 1023px)";

export const RAIL_WIDTH_KEY = "syno.railWidth";
export const RAIL_WIDTH_MIN = 270;
export const RAIL_WIDTH_MAX = 600;

export function clampRailWidth(n: number): number {
  if (!Number.isFinite(n)) return RAIL_WIDTH_MIN;
  return Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(n)));
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function capItems(items: string[]): string[] {
  if (items.length <= NOTICE_ITEMS) return items;
  return [...items.slice(0, NOTICE_ITEMS), `……等共 ${items.length} 项`];
}

/** 一条降级说明：现象（次数）：样例 —— 怎么改 */
export function describeWarning(w: MarkdownWarning): string {
  const count = w.count > 1 ? `（${w.count} 处）` : "";
  const sample = w.sample ? `，如「${w.sample}」` : "";
  return `${w.message}${count}${sample}。${w.hint}`;
}

/** 将 ISO 时间格式化为中文简洁相对时间（不含「编辑」前缀/后缀，便于顶栏与页脚复用） */
export function formatEditedRelative(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const d = new Date(ts);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatEditedFull(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 从地址栏读取当前打开的节点 ID（支持 ?n=<id> 与 /p/<id> 内部链接） */
export function readUrlNodeId(): string | null {
  const q = new URLSearchParams(window.location.search).get("n")?.trim();
  if (q) return q;
  if (window.location.pathname.startsWith("/p/")) {
    const seg = window.location.pathname.slice(3).split("/")[0]?.trim();
    if (seg) return seg;
  }
  return null;
}

/** 将活动节点 ID 同步到地址栏，保证浏览器刷新、前进/后退保持在当前文档或集合 */
export function syncUrlNodeId(nodeId: string | null, mode: "push" | "replace" = "push"): void {
  const url = new URL(window.location.href);
  if (url.pathname.startsWith("/p/")) url.pathname = "/";
  if (nodeId) {
    url.searchParams.set("n", nodeId);
  } else {
    url.searchParams.delete("n");
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  const cur = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next === cur) return;
  if (mode === "replace") window.history.replaceState(null, "", next);
  else window.history.pushState(null, "", next);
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

/** 由近至远收集树内祖先。不可见的父节点会在组树时被视为根节点边界。 */
export function getAncestorIds(nodesById: ReadonlyMap<string, NavNode>, nodeId: string): string[] {
  const ancestors: string[] = [];
  const seen = new Set([nodeId]);
  let parentId = nodesById.get(nodeId)?.parentId;
  while (parentId && nodesById.has(parentId) && !seen.has(parentId)) {
    ancestors.push(parentId);
    seen.add(parentId);
    parentId = nodesById.get(parentId)?.parentId;
  }
  return ancestors;
}

export function filterSidebarNodes(
  nodes: NavNode[],
  nodesById: ReadonlyMap<string, NavNode>,
  normalizedFilter: string,
): NavNode[] {
  if (!normalizedFilter) return nodes;
  const keep = new Set<string>();
  for (const node of nodes) {
    if (!(node.title || "无标题").toLocaleLowerCase().includes(normalizedFilter)) continue;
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

/** 深度优先收集指定节点在当前空间下的所有子文档，供「包含子页面」单文件导出串联 */
export function collectDescendantDocs(
  nodes: NavNode[],
  rootId: string,
  spaceId?: string,
): Array<{ node: NavNode; depth: number }> {
  const childrenMap = new Map<string, NavNode[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    if (spaceId && n.spaceId && n.spaceId !== spaceId) continue;
    const list = childrenMap.get(n.parentId) ?? [];
    list.push(n);
    childrenMap.set(n.parentId, list);
  }
  const out: Array<{ node: NavNode; depth: number }> = [];
  const visited = new Set<string>([rootId]);
  const walk = (parentId: string, depth: number) => {
    const kids = childrenMap.get(parentId);
    if (!kids) return;
    for (const child of kids) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (child.type !== "collection" && child.type !== "record") {
        out.push({ node: child, depth });
      }
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 1);
  return out;
}
