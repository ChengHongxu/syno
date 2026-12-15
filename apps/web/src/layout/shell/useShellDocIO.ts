import type { BlockIdExport, MarkdownWarning } from "@syno/editor";
import { downloadMarkdown, exportMarkdown, importMarkdown, importVault } from "../../lib/doc-io.ts";
import type { NavNode, Notice } from "./types.ts";

const NOTICE_ITEMS = 8;

function capItems(items: string[]): string[] {
  if (items.length <= NOTICE_ITEMS) return items;
  return [...items.slice(0, NOTICE_ITEMS), `……等共 ${items.length} 项`];
}

/** 一条降级说明：现象（次数）：样例 —— 怎么改 */
function describeWarning(w: MarkdownWarning): string {
  const count = w.count > 1 ? `（${w.count} 处）` : "";
  const sample = w.sample ? `，如「${w.sample}」` : "";
  return `${w.message}${count}${sample}。${w.hint}`;
}

/** 深度优先收集指定节点在当前空间下的所有子文档，供「包含子页面」单文件导出串联 */
function collectDescendantDocs(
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

export async function exportShellDoc(
  token: string,
  activeNode: NavNode,
  blockIds: BlockIdExport,
  nodes?: NavNode[],
  spaceId?: string,
): Promise<void> {
  const root = await exportMarkdown(activeNode.id, token, blockIds);
  const rootTitle = activeNode.title ?? root.title;
  const descendants = nodes ? collectDescendantDocs(nodes, activeNode.id, spaceId) : [];
  if (descendants.length === 0) {
    downloadMarkdown(rootTitle, root.markdown);
    return;
  }
  const rootHeading = `# ${rootTitle || "无标题"}`;
  const sections = [root.markdown.trim() ? `${rootHeading}\n\n${root.markdown}` : rootHeading];
  for (const { node: child, depth } of descendants) {
    const childRes = await exportMarkdown(child.id, token, blockIds);
    const hashes = "#".repeat(Math.min(6, depth + 1));
    const childTitle = childRes.title || child.title || "无标题";
    const heading = `${hashes} ${childTitle}`;
    sections.push(childRes.markdown.trim() ? `${heading}\n\n${childRes.markdown}` : heading);
  }
  downloadMarkdown(rootTitle, sections.join("\n\n---\n\n"));
}

export async function importShellMarkdown(file: File, spaceId: string, token: string) {
  const { node, warnings } = await importMarkdown(file, spaceId, token);
  const notice: Notice | null = warnings.length > 0 ? {
    title: `已导入「${node.title || file.name}」，但有 ${warnings.length} 类写法没能完整转换`,
    items: capItems(warnings.map(describeWarning)),
  } : null;
  return { node: { ...node, spaceId }, notice };
}

export async function importShellVault(files: File[], spaceId: string, token: string, setProgress: (value: string) => void) {
  const { imported, skipped, warned } = await importVault(files, spaceId, token, (done, total) => {
    setProgress(`导入中 ${done}/${total}`);
  });
  const first = imported[0];
  const node: NavNode | undefined = first && { id: first.id, title: first.title, type: "doc", spaceId };
  const parts = [`导入 ${imported.length} 篇`];
  if (skipped.length > 0) parts.push(`跳过 ${skipped.length} 个`);
  if (warned.length > 0) parts.push(`${warned.length} 篇有写法没能完整转换`);
  const items = [
    ...skipped.map((s) => `跳过 ${s.path}：${s.reason}`),
    ...warned.map((w) => `${w.path}：${w.warnings.map((x) => x.message + (x.count > 1 ? `（${x.count} 处）` : "")).join("；")}`),
  ];
  const notice: Notice = {
    title: parts.join("，"),
    items: items.length > 0 ? capItems(items) : undefined,
    hint: warned.length > 0 ? "单独导入某篇可以看到每类问题的修改建议" : undefined,
  };
  return { node, notice };
}
