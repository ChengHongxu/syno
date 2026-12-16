import { displayNavTitle, type NavNode } from "./shell/types.ts";

export function resolveHomeCardContext(recentNodes: readonly NavNode[], nodes: readonly NavNode[]) {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const titles = new Map<string, number>();
  for (const node of recentNodes) {
    const title = displayNavTitle(node);
    titles.set(title, (titles.get(title) ?? 0) + 1);
  }

  return new Map(recentNodes.map((node) => {
    const parent = node.parentId && node.parentId !== node.id ? nodesById.get(node.parentId) : undefined;
    return [node.id, {
      parentTitle: parent ? displayNavTitle(parent) : undefined,
      duplicateTitle: (titles.get(displayNavTitle(node)) ?? 0) > 1,
    }];
  }));
}
