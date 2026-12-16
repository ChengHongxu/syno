import { UNTITLED_PAGE_LABEL } from "../lib/domain-labels.ts";
import { readPageFavorite } from "../lib/page-identity.ts";
import { groupNodesBySpace } from "./space-scope.ts";
import { buildTree, type TreeEntry } from "./shell/sidebar-tree.ts";
import { displayNavTitle, getAncestorIds, isCaptureNotebook, type NavNode } from "./shell/types.ts";

export type HomeLibraryView = "recent" | "favorites" | "all";
export type HomeRecentLayout = "list" | "cards";

type LibraryNode = NavNode & { spaceId: string };

export interface HomeLibraryRow {
  node: NavNode;
  title: string;
  favorite: boolean;
  depth: number;
  expanded?: boolean;
  parentPath?: string;
}

const MAX_EXCERPT_LEN = 120;
const RECENT_LIMIT = 12;
const RECENT_LAYOUT_KEY = "syno.home.recentLayout";

export function readHomeRecentLayout(): HomeRecentLayout {
  try {
    return localStorage.getItem(RECENT_LAYOUT_KEY) === "cards" ? "cards" : "list";
  } catch {
    return "list";
  }
}

export function writeHomeRecentLayout(layout: HomeRecentLayout): void {
  try {
    localStorage.setItem(RECENT_LAYOUT_KEY, layout);
  } catch { /* unavailable storage */ }
}

function normalizeExcerpt(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_EXCERPT_LEN
    ? `${collapsed.slice(0, MAX_EXCERPT_LEN - 1)}…`
    : collapsed;
}

function staticExcerpt(node: NavNode): string | null {
  for (const value of [node.props?.description, node.props?.summary]) {
    if (typeof value !== "string") continue;
    const excerpt = normalizeExcerpt(value);
    if (excerpt) return excerpt;
  }
  if (node.type !== "collection") return null;
  const schema = node.props?.schema as { fields?: Array<{ name?: unknown }> } | undefined;
  const names = Array.isArray(schema?.fields)
    ? schema.fields.map((field) => typeof field?.name === "string" ? field.name.trim() : "").filter(Boolean)
    : [];
  return names.length
    ? `包含 ${names.length} 个字段：${names.slice(0, 4).join("、")}${names.length > 4 ? "…" : ""}`
    : "多视图结构化数据库";
}

export function homeCardExcerpt(node: NavNode): string | null {
  return node.type !== "collection" && typeof node.excerpt === "string"
    ? normalizeExcerpt(node.excerpt)
    : staticExcerpt(node);
}

function breakParentCycles(nodesById: Map<string, LibraryNode>) {
  const visitedFrom = new Map<string, string>();
  for (const start of nodesById.values()) {
    let node: LibraryNode | undefined = start;
    while (node && node.spaceId === start.spaceId) {
      const previousStart = visitedFrom.get(node.id);
      if (previousStart !== undefined) {
        // Revisiting a node on this walk closes a cycle. Keep its children and make it a root.
        if (previousStart === start.id) nodesById.set(node.id, { ...node, parentId: null });
        break;
      }
      visitedFrom.set(node.id, start.id);
      node = node.parentId ? nodesById.get(node.parentId) : undefined;
    }
  }
}

export function buildHomeLibrary(
  nodes: readonly NavNode[],
  recent: readonly NavNode[],
  spaceNames: ReadonlyMap<string, string>,
  defaultSpaceId: string | null,
) {
  const merged = new Map(nodes.map((node) => [node.id, node]));
  for (const node of recent) {
    const sidebarNode = merged.get(node.id);
    if (!sidebarNode) merged.set(node.id, node);
    else if (node.excerpt !== undefined) merged.set(node.id, { ...sidebarNode, excerpt: node.excerpt });
  }

  const nodesById = new Map<string, LibraryNode>();
  for (const node of merged.values()) {
    const spaceId = node.spaceId ?? defaultSpaceId;
    if (spaceId && spaceNames.has(spaceId) && node.type !== "record") {
      nodesById.set(node.id, { ...node, spaceId });
    }
  }

  breakParentCycles(nodesById);
  const byRecency = [...nodesById.values()].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  return { nodesById, byRecency, spaces: groupNodesBySpace([...nodesById.values()], defaultSpaceId) };
}

function rowFor(node: NavNode, depth = 0): HomeLibraryRow {
  return { node, depth, title: displayNavTitle(node), favorite: readPageFavorite(node.props) };
}

function parentPath(node: LibraryNode, nodesById: ReadonlyMap<string, LibraryNode>): string {
  const titles: string[] = [];
  for (const id of getAncestorIds(nodesById, node.id)) {
    const parent = nodesById.get(id);
    if (!parent || parent.spaceId !== node.spaceId) break;
    titles.push(displayNavTitle(parent));
  }
  return titles.reverse().join(" / ");
}

export function homeLibraryRows(
  { nodesById, byRecency, spaces }: ReturnType<typeof buildHomeLibrary>,
  { view, spaceId, query, expanded }: {
    view: HomeLibraryView;
    spaceId: string | null;
    query: string;
    expanded: ReadonlySet<string>;
  },
): HomeLibraryRow[] {
  const search = query.trim().normalize("NFKC").toLocaleLowerCase();
  const rows: HomeLibraryRow[] = [];
  if (view === "all" && !search) {
    const append = (entries: readonly TreeEntry[], depth: number) => {
      for (const { node, children } of entries) {
        const row = rowFor(node, depth);
        if (children.length) row.expanded = expanded.has(node.id);
        rows.push(row);
        if (row.expanded) append(children, depth + 1);
      }
    };
    for (const [id, group] of spaces) {
      if (!spaceId || id === spaceId) append(buildTree(group), 0);
    }
    return rows;
  }

  for (const node of view === "all" ? nodesById.values() : byRecency) {
    if (spaceId && node.spaceId !== spaceId) continue;
    const row = rowFor(node);
    if (search && !row.title.normalize("NFKC").toLocaleLowerCase().includes(search)) continue;
    if (view === "favorites" && !row.favorite) continue;
    if (view === "recent" && !search && !row.favorite && node.type !== "collection" && !isCaptureNotebook(node)
      && row.title === UNTITLED_PAGE_LABEL && !node.excerpt?.trim() && !staticExcerpt(node)) continue;
    row.parentPath = parentPath(node, nodesById) || undefined;
    rows.push(row);
    if (view === "recent" && !search && rows.length === RECENT_LIMIT) break;
  }
  return rows;
}
