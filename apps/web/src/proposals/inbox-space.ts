/**
 * 全局收件箱的空间归属展示与按空间筛选纯函数工具。
 *
 * 约定：
 * - 收件箱默认展示整个工作区的待办（spaceFilter === "all"），不遗漏任何空间的审批与告警；
 * - 切换到具体空间时，分栏列表、计数与批量操作范围均严格收敛到该空间；
 * - 提案支持跨空间变更（spaceIds / spaceNames 为数组），只要涉及目标空间即匹配。
 */

export interface InboxSpaceOption {
  id: string;
  name: string;
  defaultTags?: string[];
}

export interface OrderedInboxSpaceOption extends InboxSpaceOption {
  isCurrent: boolean;
}

export interface InboxCountsLike {
  proposals: number;
  memoryCandidates?: number;
  mentions: number;
  stale: number;
  failedTasks: number;
  total: number;
}

export function orderInboxSpaceOptions(
  spaces: readonly InboxSpaceOption[],
  activeSpaceId: string | null | undefined,
): OrderedInboxSpaceOption[] {
  const ordered: OrderedInboxSpaceOption[] = [];
  if (activeSpaceId) {
    const active = spaces.find((s) => s.id === activeSpaceId);
    if (active) ordered.push({ ...active, isCurrent: true });
  }
  for (const s of spaces) {
    if (s.id === activeSpaceId) continue;
    ordered.push({ ...s, isCurrent: false });
  }
  return ordered;
}

export function matchesProposalSpace(
  proposal: { spaceId?: string | null; spaceIds?: readonly string[] },
  spaceFilter: string,
): boolean {
  if (spaceFilter === "all") return true;
  if (proposal.spaceIds && proposal.spaceIds.length > 0) {
    return proposal.spaceIds.includes(spaceFilter);
  }
  return proposal.spaceId === spaceFilter;
}

export function matchesItemSpace(
  spaceId: string | null | undefined,
  spaceFilter: string,
): boolean {
  if (spaceFilter === "all") return true;
  return spaceId === spaceFilter;
}

export function formatProposalSpaceLabel(
  proposal: { spaceName?: string | null; spaceNames?: readonly string[] },
  fallback = "全局",
): string {
  const names =
    proposal.spaceNames && proposal.spaceNames.length > 0
      ? proposal.spaceNames
      : proposal.spaceName
        ? [proposal.spaceName]
        : [];
  if (names.length === 0) return fallback;
  return names.join(" · ");
}

export function computeFilteredInboxCounts(params: {
  spaceFilter: string;
  serverCounts: InboxCountsLike;
  filteredOpenProposalsCount: number;
  filteredMemoryCandidatesCount?: number;
  filteredUnreadMentionsCount: number;
  filteredStaleCount: number;
  filteredUnackedFailedCount: number;
}): InboxCountsLike {
  if (params.spaceFilter === "all") {
    return { ...params.serverCounts, memoryCandidates: params.serverCounts.memoryCandidates ?? 0 };
  }
  const proposals = params.filteredOpenProposalsCount;
  const memoryCandidates = params.filteredMemoryCandidatesCount ?? 0;
  const mentions = params.filteredUnreadMentionsCount;
  const stale = params.filteredStaleCount;
  const failedTasks = params.filteredUnackedFailedCount;
  return {
    proposals,
    memoryCandidates,
    mentions,
    stale,
    failedTasks,
    total: proposals + memoryCandidates + mentions + stale + failedTasks,
  };
}
