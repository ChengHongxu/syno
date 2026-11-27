/**
 * 多空间视图隔离（方案 A）纯函数工具。
 *
 * 约定：
 * - 侧栏目录树、收藏夹、首页工作台均严格按当前活跃空间过滤；
 * - 跨空间打开文档（链接、⌘K、收件箱、回收站还原、浏览器前进/后退）时同步切换活跃空间；
 * - 切换或新建空间时，若当前文档不属于目标空间，则退回目标空间首页；
 * - 顶栏面包屑优先按文档真实所属 spaceId 解析空间名，避免误标。
 */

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

/** 按当前空间过滤节点列表（用于侧栏树、收藏夹、首页工作台、同空间移动弹窗）。 */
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
  return spaces.find((s) => s.id === activeSpaceId)?.name ?? spaces[0]?.name ?? "工作空间";
}

/** 切换到目标空间时，当前活动文档不属于目标空间则应清空并展示目标空间首页。 */
export function shouldClearActiveNodeOnSpaceSwitch(
  activeNode: { spaceId?: string } | null | undefined,
  targetSpaceId: string,
): boolean {
  if (!activeNode) return false;
  return activeNode.spaceId !== targetSpaceId;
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
