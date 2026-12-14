import { normalizeTags } from "../lib/tags.ts";
import type { NavNode } from "./shell/types.ts";

export type PageFilter = "all" | "doc" | "collection";
export type PageSort = "updatedAt" | "title";

const titleCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

function pageTags(node: NavNode, defaults: ReadonlyMap<string, string[]>): Set<string> {
  return new Set([...normalizeTags(node.props ? node.props.tags : node.tags), ...(defaults.get(node.spaceId ?? "") ?? [])]);
}

export function rankPageTags(nodes: NavNode[], defaults: ReadonlyMap<string, string[]>): string[] {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    for (const tag of pageTags(node, defaults)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts].sort(([a, countA], [b, countB]) => countB - countA || titleCollator.compare(a, b))
    .map(([tag]) => tag);
}

export function selectAllPages(
  nodes: NavNode[],
  query: string,
  filter: PageFilter,
  sortBy: PageSort,
  selectedTags: readonly string[] = [],
  defaults: ReadonlyMap<string, string[]> = new Map(),
): NavNode[] {
  const needle = query.trim().toLocaleLowerCase();
  return nodes
    .filter((node) => {
      const type = node.type === "collection" ? "collection" : "doc";
      const tags = selectedTags.length ? pageTags(node, defaults) : null;
      return (!tags || selectedTags.every((tag) => tags.has(tag)))
        && (filter === "all" || filter === type)
        && (node.title || "无标题").toLocaleLowerCase().includes(needle);
    })
    .sort(sortBy === "title"
      ? (a, b) => titleCollator.compare(a.title || "无标题", b.title || "无标题")
      : (a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}
