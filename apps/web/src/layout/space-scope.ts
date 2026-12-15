export const ACTIVE_SPACE_STORAGE_KEY = "syno.activeSpaceId";

export interface SpaceScopedNode {
  id: string;
  type?: string;
  spaceId?: string;
  parentId?: string | null;
}

export interface SpaceIdentity {
  id: string;
  name: string;
}

export function readStoredSpaceId(): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? (localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY) || null)
      : null;
  } catch {
    return null;
  }
}

export function writeStoredSpaceId(spaceId: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (spaceId) localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, spaceId);
    else localStorage.removeItem(ACTIVE_SPACE_STORAGE_KEY);
  } catch {
    // 隐私模式或禁用存储时忽略
  }
}

/** 按当前空间过滤节点列表，兼容缺失空间 ID 的旧元数据。 */
export function filterNodesBySpace<T extends { spaceId?: string }>(
  nodes: readonly T[],
  activeSpaceId: string | null,
): T[] {
  if (!activeSpaceId) return [...nodes];
  return nodes.filter((n) => !n.spaceId || n.spaceId === activeSpaceId);
}

/** 顶栏面包屑根级空间名：优先按当前活动文档真实所属 spaceId 查找，其次回退当前活跃空间。 */
export function resolveBreadcrumbSpaceName(
  activeNodeSpaceId: string | undefined,
  activeSpaceId: string | null,
  spaces: readonly SpaceIdentity[],
): string {
  if (activeNodeSpaceId) {
    const ownerSpace = spaces.find((s) => s.id === activeNodeSpaceId);
    if (ownerSpace) return ownerSpace.name;
  }
  return spaces.find((s) => s.id === activeSpaceId)?.name ?? spaces[0]?.name ?? "空间";
}

/** 按所属空间分组，缺失空间 ID 的旧数据只归入默认空间。 */
export function groupNodesBySpace<T extends { spaceId?: string }>(nodes: readonly T[], fallback: string | null) {
  const groups = new Map<string, T[]>();
  for (const node of nodes) {
    const id = node.spaceId ?? fallback;
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(node);
    else groups.set(id, [node]);
  }
  return groups;
}

/** 删除当前文档后的兜底切换：只在同空间内寻找邻近文档，避免误跳到其他空间。 */
export function pickDeleteFallbackNode<T extends SpaceScopedNode>(
  nodes: readonly T[],
  deletedIds: ReadonlySet<string>,
  deletedNode: { spaceId?: string; parentId?: string | null },
): T | null {
  const remaining = nodes.filter(
    (n) =>
      !deletedIds.has(n.id) &&
      n.type !== "record" &&
      (!deletedNode.spaceId || !n.spaceId || n.spaceId === deletedNode.spaceId),
  );
  const sameParent = remaining.find((n) => (n.parentId ?? null) === (deletedNode.parentId ?? null));
  return sameParent ?? remaining[0] ?? null;
}
