import { CAPTURE_INBOX_PROP, type CaptureDraft } from "../../capture/capture-blocks.ts";
import { CAPTURE_NOTEBOOK_TITLE, UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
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
  tags?: string[];
  updatedAt?: string;
  createdAt?: string;
}

export function isCaptureNotebook(node: NavNode): boolean {
  return node.props?.[CAPTURE_INBOX_PROP] === true || node.props?.synoCaptureInbox === true;
}

export function displayNavTitle(node: NavNode): string {
  return isCaptureNotebook(node) ? CAPTURE_NOTEBOOK_TITLE : node.title.trim() || UNTITLED_PAGE_LABEL;
}

export interface SpaceRow {
  id: string;
  name: string;
  icon?: string | null;
  defaultTags?: string[];
}

/** 顶栏下方的提示：一句结论，必要时附逐条明细和修改建议 */
export interface Notice {
  title: string;
  items?: string[];
  hint?: string;
  action?: { label: string; onClick: () => void };
}

export interface CaptureRequest {
  draft?: Partial<CaptureDraft>;
  spaceId?: string | null;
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

export type RightPanelKind = "audit" | "comments" | "revisions" | null;

export interface SettingsTarget {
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
/** 窄屏断点，与 Shell.module.css 末尾的 @media 一致 */
export const NARROW = "(max-width: 1023px)";

export const RAIL_WIDTH_KEY = "syno.railWidth";
export const RAIL_WIDTH_MIN = 220;
export const RAIL_WIDTH_MAX = 480;

export function clampRailWidth(n: number): number {
  if (!Number.isFinite(n) || !n) return 270;
  return Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(n)));
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function formatEditedFull(iso?: string, withSeconds = false): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: withSeconds ? "2-digit" : undefined,
  });
}

export function navNodeTooltip(node: NavNode, nodesById: ReadonlyMap<string, NavNode>): string {
  const title = displayNavTitle(node);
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

export interface AgentDispatchDetail {
  agentId?: string;
  instruction?: string;
  nodeId?: string | null;
  nodeTitle?: string | null;
  spaceId?: string | null;
}
