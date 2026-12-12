import type { NavNode } from "./shell/types.ts";

export type PageFilter = "all" | "doc" | "collection";
export type PageSort = "updatedAt" | "title";

const titleCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export function selectAllPages(
  nodes: NavNode[],
  query: string,
  filter: PageFilter,
  sortBy: PageSort,
): NavNode[] {
  const needle = query.trim().toLocaleLowerCase();
  return nodes
    .filter((node) => {
      const type = node.type === "collection" ? "collection" : "doc";
      return (filter === "all" || filter === type)
        && (node.title || "无标题").toLocaleLowerCase().includes(needle);
    })
    .sort(sortBy === "title"
      ? (a, b) => titleCollator.compare(a.title || "无标题", b.title || "无标题")
      : (a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}
