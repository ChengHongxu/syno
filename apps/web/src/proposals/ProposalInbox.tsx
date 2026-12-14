import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { EmptyState, Button, Input, Modal, Tag } from "@syno/ui";
import { useState, useEffect, useMemo, useCallback, useRef, type TouchEvent } from "react";
import { callOp, SynoApiError } from "../lib/api.ts";
import styles from "./ProposalInbox.module.css";
import ProposalDiff, {
  ProposalResolutionView,
  ProposalReviewsSection,
  buildProposalSelections,
  collectSelectableUnits,
  type ChangeDescription,
  type ProposalResolution,
  type ProposalReview,
  type ProposalStaleConflict,
} from "./ProposalDiff.tsx";
import { XIcon } from "../components/icons.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import type { InitialMemoryState } from "./memory-inbox.ts";
import MemoryInboxSection from "./MemoryInboxSection.tsx";
import {
  computeFilteredInboxCounts,
  formatProposalSpaceLabel,
  matchesItemSpace,
  matchesProposalSpace,
  orderInboxSpaceOptions,
  type InboxSpaceOption,
  type InboxCountsLike,
} from "./inbox-space.ts";

function ArrowUpRightIcon() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M7 17 17 7" />
      <path d="M7 7h10v10" />
    </svg>
  );
}

function StatusTag({ status, children }: { status: string; children: string }) {
  const colors = { approved: "green", applied: "green", partial: "blue", rejected: "red", failed: "red", unread: "blue", stale: "orange" } as const;
  return <Tag size="sm" color={colors[status as keyof typeof colors] ?? "gray"}>{children}</Tag>;
}

interface Proposal {
  id: string;
  sessionId: string | null;
  authorId: string;
  authorName: string;
  title: string;
  rationale: string | null;
  riskClass: number;
  baseRisk: number;
  riskReasons: string[];
  status: string;
  reviewedBy: string | null;
  reviewerName: string | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  resolution: ProposalResolution | null;
  createdAt: string;
  targetNodeId?: string;
  spaceId?: string | null;
  spaceName?: string | null;
  spaceIds?: string[];
  spaceNames?: string[];
  stale?: boolean;
  staleConflicts?: ProposalStaleConflict[];
  changes: ChangeDescription[];
  reviews?: ProposalReview[];
}

export type InboxCounts = InboxCountsLike;

interface MentionInboxItem {
  id: string;
  sourceNodeId: string;
  sourceTitle: string;
  sourceType: string;
  spaceId?: string;
  spaceName: string;
  blockId: string;
  snippet: string;
  authorId: string;
  authorName: string;
  authorKind: string;
  readAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StaleNodeInboxItem {
  nodeId: string;
  title: string;
  type: string;
  spaceId?: string;
  spaceName: string;
  verifiedByName: string | null;
  verifiedAt: string | null;
  reviewDueAt: string | null;
  updatedAt: string;
  updatedByName: string;
  backlinkCount: number;
  reason: string;
}

interface FailedTaskInboxItem {
  sessionId: string;
  title: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  errorMessage: string;
  failedOp: string | null;
  targetNodeId: string | null;
  targetNodeTitle: string | null;
  spaceId?: string | null;
  spaceName?: string | null;
  reversibleChangeCount: number;
  startedAt: string;
  failedAt: string;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
}

export interface ProposalInboxProps {
  token: string;
  spaces?: InboxSpaceOption[];
  activeSpaceId?: string | null;
  initialTab?: CategoryTab;
  initialTabVersion?: number;
  initialMemoryState?: InitialMemoryState;
  tagRefreshVersion?: number;
  getNodePath?: (nodeId: string) => string | undefined;
  onApplied?: () => void;
  onNavigateNode?: (nodeId: string, blockId?: string | null) => void;
  onCountsChange?: (counts: InboxCounts) => void;
}

export type CategoryTab = "proposals" | "memories" | "mentions" | "stale" | "failedTasks";
type ProposalFilter = "open" | "resolved";
type MentionFilter = "unread" | "all";
type FailedFilter = "unacked" | "all";

const STATUS_LABEL: Record<string, string> = {
  open: "待处理",
  approved: "已批准",
  partial: "部分接受",
  rejected: "已驳回",
  applied: "已执行",
};

const OP_LABEL: Record<string, string> = {
  "node.create": "创建文档",
  "node.setBlocks": "覆盖正文",
  "node.patchBlocks": "块级修改",
  "node.updateTitle": "修改标题",
  "node.setReviewState": "设置审阅状态",
  "node.move": "移动节点",
  "node.delete": "删除节点",
  "node.restore": "恢复节点",
  "record.create": "新建记录",
  "record.update": "修改记录",
  "collection.updateSchema": "修改数据库字段",
  "file.upload": "上传文件",
  "file.delete": "删除文件",
  "proposal.create": "提交提案",
};

const CRITIC_VERDICT_LABEL: Record<ProposalReview["verdict"], string> = {
  pass: "初审通过",
  warn: "初审需注意",
  block_recommended: "建议拦截",
};

const EMPTY_COUNTS: InboxCounts = {
  proposals: 0,
  memoryCandidates: 0,
  mentions: 0,
  stale: 0,
  failedTasks: 0,
  total: 0,
};

export default function ProposalInbox({
  token,
  spaces = [],
  activeSpaceId,
  initialTab,
  initialTabVersion,
  initialMemoryState,
  tagRefreshVersion = 0,
  getNodePath,
  onApplied,
  onNavigateNode,
  onCountsChange,
}: ProposalInboxProps) {
  const initialTabRef = useRef<CategoryTab | undefined>(initialTab);
  initialTabRef.current = initialTab;
  const [category, setCategory] = useState<CategoryTab>(initialTab ?? "proposals");
  const [spaceFilter, setSpaceFilter] = useState<string>("all");

  const orderedSpaceOptions = useMemo(
    () => orderInboxSpaceOptions(spaces, activeSpaceId),
    [spaces, activeSpaceId],
  );
  const activeFilterSpaceName = useMemo(
    () => (spaceFilter === "all" ? null : spaces.find((s) => s.id === spaceFilter)?.name ?? null),
    [spaceFilter, spaces],
  );

  useEffect(() => {
    if (spaceFilter !== "all" && spaces.length > 0 && !spaces.some((s) => s.id === spaceFilter)) {
      setSpaceFilter("all");
    }
  }, [spaceFilter, spaces]);

  useEffect(() => {
    if (initialTab) {
      setCategory(initialTab);
      setMobilePane("list");
    }
  }, [initialTab, initialTabVersion]);

  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 768px)").matches
      : false,
  );
  const [mobilePane, setMobilePane] = useState<"list" | "detail">("list");
  const [swipeState, setSwipeState] = useState<{ id: string; dx: number } | null>(null);
  const swipeTrackRef = useRef<{
    id: string;
    startX: number;
    startY: number;
    locked: "h" | "v" | null;
    lastDx: number;
  } | null>(null);
  const ignoreNextClickRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 768px)");
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // 收件箱计数与列表明细（由 inbox.list 返回）
  const [counts, setCounts] = useState<InboxCounts>(EMPTY_COUNTS);
  const [memoryCandidateCountsBySpace, setMemoryCandidateCountsBySpace] = useState<
    Array<{ spaceId: string | null; count: number }>
  >([]);
  const [mentions, setMentions] = useState<MentionInboxItem[]>([]);
  const [staleNodes, setStaleNodes] = useState<StaleNodeInboxItem[]>([]);
  const [failedTasks, setFailedTasks] = useState<FailedTaskInboxItem[]>([]);

  // 提案分栏状态
  const [proposalFilter, setProposalFilter] = useState<ProposalFilter>("open");
  const [openProposals, setOpenProposals] = useState<Proposal[]>([]);
  const [resolvedProposals, setResolvedProposals] = useState<Proposal[]>([]);
  const [checkedProposalIds, setCheckedProposalIds] = useState<Set<string>>(new Set());
  const proposalListRef = useRef<HTMLUListElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [selectedUnits, setSelectedUnits] = useState<Set<string>>(new Set());
  const [partialNote, setPartialNote] = useState("");

  // 提及分栏状态
  const [mentionFilter, setMentionFilter] = useState<MentionFilter>("unread");
  const [selectedMentionId, setSelectedMentionId] = useState<string | null>(null);

  // 过期知识分栏状态
  const [selectedStaleNodeId, setSelectedStaleNodeId] = useState<string | null>(null);
  const [checkedStaleIds, setCheckedStaleIds] = useState<Set<string>>(new Set());
  const [extendDays, setExtendDays] = useState<number>(90);

  // 失败任务分栏状态
  const [failedFilter, setFailedFilter] = useState<FailedFilter>("unacked");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  // 通用加载与反馈状态
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [memoryRefreshVersion, setMemoryRefreshVersion] = useState(0);
  const loadSeqRef = useRef(0);

  const loadAll = useCallback(async (isInitial = false) => {
    const seq = ++loadSeqRef.current;
    if (isInitial) setLoading(true);
    setLoadError(null);
    try {
      const [inboxData, openData, recentData] = await Promise.all([
        callOp<{
          counts: InboxCounts;
          memoryCandidateCountsBySpace?: Array<{ spaceId: string | null; count: number }>;
          mentions: MentionInboxItem[];
          staleNodes: StaleNodeInboxItem[];
          failedTasks: FailedTaskInboxItem[];
        }>("inbox.list", { includeReadMentions: true, includeAckedTasks: true, limit: 60 }, token),
        callOp<{ proposals: Proposal[] }>("proposal.list", { status: "open", limit: 50 }, token).catch(
          () => ({ proposals: [] as Proposal[] }),
        ),
        callOp<{ proposals: Proposal[] }>("proposal.list", { limit: 60 }, token).catch(
          () => ({ proposals: [] as Proposal[] }),
        ),
      ]);

      if (seq !== loadSeqRef.current) return;

      setCounts(inboxData.counts);
      setMemoryCandidateCountsBySpace(inboxData.memoryCandidateCountsBySpace ?? []);
      onCountsChange?.(inboxData.counts);
      setMentions(inboxData.mentions);
      setStaleNodes(inboxData.staleNodes);
      setFailedTasks(inboxData.failedTasks);
      setOpenProposals(openData.proposals);
      const openIds = new Set(openData.proposals.map((proposal) => proposal.id));
      setCheckedProposalIds((prev) => new Set([...prev].filter((id) => openIds.has(id))));
      setResolvedProposals(recentData.proposals.filter((p) => p.status !== "open"));

      // 首次打开收件箱时，若未显式指定分栏，则优先切到首个非空待办分栏；
      // 若调用方显式指定了 initialTab（例如首页「过期知识提醒」直达 stale），始终停留在目标分栏。
      if (isInitial && !initialTabRef.current) {
        if (inboxData.counts.proposals > 0) setCategory("proposals");
        else if ((inboxData.counts.memoryCandidates ?? 0) > 0) setCategory("memories");
        else if (inboxData.counts.mentions > 0) setCategory("mentions");
        else if (inboxData.counts.stale > 0) setCategory("stale");
        else if (inboxData.counts.failedTasks > 0) setCategory("failedTasks");
      }

      // 同步过期知识多选集合（剔除已复盘消失的节点，首次默认全选待复盘项）
      setCheckedStaleIds((prev) => {
        const validIds = new Set(inboxData.staleNodes.map((s) => s.nodeId));
        if (isInitial) return validIds;
        const next = new Set<string>();
        for (const id of prev) {
          if (validIds.has(id)) next.add(id);
        }
        return next;
      });
    } catch (e) {
      if (seq === loadSeqRef.current) {
        const message = e instanceof Error ? e.message : String(e);
        if (isInitial) setLoadError(message);
        else setActionError(message);
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [token, onCountsChange]);

  useEffect(() => {
    void loadAll(true);
    return () => { loadSeqRef.current += 1; };
  }, [loadAll]);

  const onMemoryMutated = useCallback(() => {
    setMemoryRefreshVersion((version) => version + 1);
    void loadAll();
    onApplied?.();
  }, [loadAll, onApplied]);

  /* ── 按空间过滤四类数据与计数 ── */
  const filteredOpenProposals = useMemo(
    () => openProposals.filter((p) => matchesProposalSpace(p, spaceFilter)),
    [openProposals, spaceFilter],
  );
  const filteredResolvedProposals = useMemo(
    () => resolvedProposals.filter((p) => matchesProposalSpace(p, spaceFilter)),
    [resolvedProposals, spaceFilter],
  );
  const filteredMentions = useMemo(
    () => mentions.filter((m) => matchesItemSpace(m.spaceId, spaceFilter)),
    [mentions, spaceFilter],
  );
  const filteredStaleNodes = useMemo(
    () => staleNodes.filter((s) => matchesItemSpace(s.spaceId, spaceFilter)),
    [staleNodes, spaceFilter],
  );
  const filteredFailedTasks = useMemo(
    () => failedTasks.filter((t) => matchesItemSpace(t.spaceId, spaceFilter)),
    [failedTasks, spaceFilter],
  );

  const displayCounts = useMemo(
    () =>
      computeFilteredInboxCounts({
        spaceFilter,
        serverCounts: counts,
        filteredOpenProposalsCount: filteredOpenProposals.length,
        filteredMemoryCandidatesCount: memoryCandidateCountsBySpace.find((entry) => entry.spaceId === spaceFilter)?.count,
        filteredUnreadMentionsCount: filteredMentions.filter((m) => !m.readAt).length,
        filteredStaleCount: filteredStaleNodes.length,
        filteredUnackedFailedCount: filteredFailedTasks.filter((t) => !t.acknowledgedAt).length,
      }),
    [
      spaceFilter,
      counts,
      memoryCandidateCountsBySpace,
      filteredOpenProposals.length,
      filteredMentions,
      filteredStaleNodes.length,
      filteredFailedTasks,
    ],
  );

  /* ── 提案分栏派生状态 ── */
  const activeProposals =
    proposalFilter === "open" ? filteredOpenProposals : filteredResolvedProposals;

  const selectedProposal = useMemo(() => {
    if (activeProposals.length === 0) return null;
    if (selectedProposalId) {
      const match = activeProposals.find((p) => p.id === selectedProposalId);
      if (match) return match;
    }
    return activeProposals[0] ?? null;
  }, [activeProposals, selectedProposalId]);

  const allUnitIds = useMemo(
    () =>
      selectedProposal && selectedProposal.status === "open"
        ? collectSelectableUnits(selectedProposal.changes)
        : [],
    [selectedProposal],
  );

  useEffect(() => {
    if (selectedProposal && selectedProposal.status === "open") {
      setSelectedUnits(new Set(collectSelectableUnits(selectedProposal.changes)));
    } else {
      setSelectedUnits(new Set());
    }
    setPartialNote("");
  }, [selectedProposal?.id, selectedProposal?.status]);

  /* ── 提及分栏派生状态 ── */
  const visibleMentions = useMemo(
    () => (mentionFilter === "unread" ? filteredMentions.filter((m) => !m.readAt) : filteredMentions),
    [filteredMentions, mentionFilter],
  );

  const selectedMention = useMemo(() => {
    if (visibleMentions.length === 0) return null;
    if (selectedMentionId) {
      const match = visibleMentions.find((m) => m.id === selectedMentionId);
      if (match) return match;
    }
    return visibleMentions[0] ?? null;
  }, [visibleMentions, selectedMentionId]);

  /* ── 过期知识分栏派生状态 ── */
  const selectedStale = useMemo(() => {
    if (filteredStaleNodes.length === 0) return null;
    if (selectedStaleNodeId) {
      const match = filteredStaleNodes.find((s) => s.nodeId === selectedStaleNodeId);
      if (match) return match;
    }
    return filteredStaleNodes[0] ?? null;
  }, [filteredStaleNodes, selectedStaleNodeId]);

  /* ── 失败任务分栏派生状态 ── */
  const visibleFailedTasks = useMemo(
    () =>
      failedFilter === "unacked"
        ? filteredFailedTasks.filter((t) => !t.acknowledgedAt)
        : filteredFailedTasks,
    [filteredFailedTasks, failedFilter],
  );

  const selectedTask = useMemo(() => {
    if (visibleFailedTasks.length === 0) return null;
    if (selectedSessionId) {
      const match = visibleFailedTasks.find((t) => t.sessionId === selectedSessionId);
      if (match) return match;
    }
    return visibleFailedTasks[0] ?? null;
  }, [visibleFailedTasks, selectedSessionId]);

  /* ── 提案动作 ── */
  function toggleUnit(unitId: string) {
    setSelectedUnits((prev) => {
      const next = new Set(prev);
      if (next.has(unitId)) next.delete(unitId);
      else next.add(unitId);
      return next;
    });
  }

  function toggleGroup(unitIds: string[], check: boolean) {
    setSelectedUnits((prev) => {
      const next = new Set(prev);
      for (const u of unitIds) {
        if (check) next.add(u);
        else next.delete(u);
      }
      return next;
    });
  }

  const [dialogState, setDialogState] = useState<
    | { kind: "approve"; proposal: Proposal }
    | { kind: "force_approve"; proposal: Proposal; partial: boolean }
    | { kind: "batch"; action: "approve" | "reject"; proposals: Proposal[] }
    | null
  >(null);
  const [rejectModal, setRejectModal] = useState<{ proposalId: string; title: string } | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [rejectSaveAsGuideline, setRejectSaveAsGuideline] = useState(false);
  const [rejectGuidelineTitle, setRejectGuidelineTitle] = useState("");

  useEffect(() => {
    if (category !== "proposals" || !selectedProposal || activeProposals.length < 2 || dialogState || rejectModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable], [role=menu]")) return;
      const direction = event.key === "ArrowDown" || event.key === "j" ? 1
        : event.key === "ArrowUp" || event.key === "k" ? -1 : 0;
      if (!direction) return;
      const next = activeProposals[activeProposals.indexOf(selectedProposal) + direction];
      if (!next) return;
      event.preventDefault();
      setSelectedProposalId(next.id);
      const trigger = proposalListRef.current?.querySelector<HTMLButtonElement>(`[data-proposal-id="${next.id}"] button`);
      if (proposalListRef.current?.contains(document.activeElement)) trigger?.focus({ preventScroll: true });
      trigger?.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [category, selectedProposal, activeProposals, dialogState, rejectModal]);

  useEffect(() => {
    if (detailRef.current) detailRef.current.scrollTop = 0;
  }, [selectedProposal?.id, mobilePane]);

  const selectedForBatch = filteredOpenProposals.filter((proposal) => checkedProposalIds.has(proposal.id));

  function toggleProposalForBatch(id: string, checked: boolean) {
    setCheckedProposalIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function requestFullApproval(proposal: Proposal, force = false) {
    return callOp<{
      appliedCount: number;
      promoted: { from: number; to: number; approvals: number } | null;
    }>("proposal.approve", { proposalId: proposal.id, ...(force ? { force: true } : {}) }, token);
  }

  async function executeBatch(action: "approve" | "reject", proposals: Proposal[]) {
    setActionLoading(true);
    setActionError(null);
    const succeeded = new Set<string>();
    const failed: string[] = [];
    try {
      for (const proposal of proposals) {
        try {
          if (action === "approve") await requestFullApproval(proposal);
          else await callOp("proposal.reject", { proposalId: proposal.id }, token);
          succeeded.add(proposal.id);
        } catch (error) {
          failed.push(`「${proposal.title}」${error instanceof Error ? error.message : "处理失败"}`);
        }
      }
      setCheckedProposalIds((prev) => new Set([...prev].filter((id) => !succeeded.has(id))));
      setNotice(`已${action === "approve" ? "批准" : "拒绝"} ${succeeded.size} 份提案${failed.length ? `，${failed.length} 份处理失败` : ""}。`);
      if (failed.length > 0) setActionError(failed.join("。"));
      if (succeeded.size > 0 && action === "approve") onApplied?.();
      await loadAll();
    } finally {
      setActionLoading(false);
    }
  }

  async function executeApproveFull(proposal: Proposal, force = false) {
    setActionLoading(true);
    setActionError(null);
    try {
      const res = await requestFullApproval(proposal, force);
      setNotice(
        res.promoted
          ? `已批准。${proposal.authorName} 累计获批 ${res.promoted.approvals} 次，信任等级自动从 L${res.promoted.from} 升到 L${res.promoted.to}，此后 L2 操作免审批（可在 Agent 页一键降级）。`
          : `${force ? "已强制覆盖批准" : "已批准"}提案「${proposal.title}」，共执行 ${res.appliedCount} 项变更。`,
      );
      onApplied?.();
      await loadAll();
    } catch (e) {
      const isConflict =
        (e instanceof SynoApiError && e.code === "conflict") ||
        (e instanceof Error && e.message.includes("PROPOSAL_STALE_CONFLICT"));
      if (isConflict && !force) {
        setActionError("原文在提案期间已被修改，存在并发冲突。请刷新核对原文档，或确认无误后选择「仍强制覆盖批准」。");
        void loadAll();
      } else {
        setActionError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setActionLoading(false);
    }
  }

  function approveFull(proposal: Proposal) {
    setDialogState({ kind: "approve", proposal });
  }

  async function approvePartial(proposal: Proposal, force = false) {
    const selections = buildProposalSelections(proposal.changes, selectedUnits);
    if (selections.length === 0) return;
    setActionLoading(true);
    setActionError(null);
    try {
      const res = await callOp<{
        status: "approved" | "partial";
        appliedCount: number;
        resolution: ProposalResolution | null;
      }>(
        "proposal.approve",
        {
          proposalId: proposal.id,
          selections,
          reason: partialNote.trim() || undefined,
          ...(force ? { force: true } : {}),
        },
        token,
      );
      const acceptedN = res.resolution?.acceptedCount ?? selectedUnits.size;
      const skippedN = res.resolution?.skippedCount ?? allUnitIds.length - selectedUnits.size;
      setNotice(
        `${force ? "已强制覆盖并部分接受" : "已部分接受"}「${proposal.title}」：执行 ${acceptedN} 项，跳过 ${skippedN} 项，结果已回传给 ${proposal.authorName}。`,
      );
      onApplied?.();
      await loadAll();
    } catch (e) {
      const isConflict =
        (e instanceof SynoApiError && e.code === "conflict") ||
        (e instanceof Error && e.message.includes("PROPOSAL_STALE_CONFLICT"));
      if (isConflict && !force) {
        setActionError("所选变更对应的原文已被修改，存在并发冲突。请核对原文档或确认后选择「仍强制覆盖批准」。");
        void loadAll();
      } else {
        setActionError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setActionLoading(false);
    }
  }

  async function executeRejectProposal(
    proposalId: string,
    reason: string,
    saveAsGuideline: boolean,
    guidelineTitle: string,
  ) {
    setActionLoading(true);
    setActionError(null);
    const trimmedReason = reason.trim();
    const trimmedTitle = guidelineTitle.trim();
    try {
      const res = await callOp<{ ok: boolean; guidelineIds?: string[] }>(
        "proposal.reject",
        {
          proposalId,
          reason: trimmedReason || undefined,
          ...(saveAsGuideline && trimmedReason
            ? { saveAsGuideline: trimmedTitle ? { title: trimmedTitle } : {} }
            : {}),
        },
        token,
      );
      setNotice(
        res.guidelineIds && res.guidelineIds.length > 0
          ? `已驳回该提案，并将驳回理由沉淀为本空间协作准则（共 ${res.guidelineIds.length} 条）。`
          : "已驳回该提案，理由已回传给提交者。",
      );
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  function rejectProposal(proposalId: string, title?: string) {
    setRejectReason("");
    setRejectSaveAsGuideline(false);
    setRejectGuidelineTitle("");
    setRejectModal({ proposalId, title: title ?? "" });
  }

  function handleSwipeStart(p: Proposal, e: TouchEvent<HTMLElement>) {
    if (!isMobile || p.status !== "open" || actionLoading) return;
    const touch = e.touches[0];
    if (!touch) return;
    swipeTrackRef.current = {
      id: p.id,
      startX: touch.clientX,
      startY: touch.clientY,
      locked: null,
      lastDx: 0,
    };
  }

  function handleSwipeMove(p: Proposal, e: TouchEvent<HTMLElement>) {
    const track = swipeTrackRef.current;
    if (!track || track.id !== p.id) return;
    const touch = e.touches[0];
    if (!touch) return;
    const dx = touch.clientX - track.startX;
    const dy = touch.clientY - track.startY;
    if (!track.locked) {
      if (Math.hypot(dx, dy) < 10) return;
      track.locked = Math.abs(dx) > Math.abs(dy) * 1.4 ? "h" : "v";
    }
    if (track.locked !== "h") return;
    const clamped = Math.max(-132, Math.min(132, dx));
    track.lastDx = clamped;
    setSwipeState({ id: p.id, dx: clamped });
  }

  function handleSwipeEnd(p: Proposal) {
    const track = swipeTrackRef.current;
    swipeTrackRef.current = null;
    if (!track || track.id !== p.id) {
      setSwipeState(null);
      return;
    }
    const { locked, lastDx } = track;
    setSwipeState(null);
    if (locked !== "h") return;
    ignoreNextClickRef.current = true;
    window.setTimeout(() => {
      ignoreNextClickRef.current = false;
    }, 250);
    if (lastDx >= 84) {
      approveFull(p);
    } else if (lastDx <= -84) {
      setSelectedProposalId(p.id);
      setMobilePane("detail");
      rejectProposal(p.id, p.title);
    }
  }

  /* ── 提及动作 ── */
  async function markMentionRead(mentionIds?: string[], unread = false) {
    setActionLoading(true);
    setActionError(null);
    try {
      const payload = mentionIds ? { mentionIds, unread } : { all: true };
      const res = await callOp<{ updated: number }>("inbox.markMentionRead", payload, token);
      if (!mentionIds) {
        setNotice(`已将 ${res.updated} 条未读提及全部标为已读。`);
      }
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  async function openMentionDoc(m: MentionInboxItem) {
    if (!m.readAt) {
      await callOp("inbox.markMentionRead", { mentionIds: [m.id] }, token)
        .then(() => { void loadAll(); })
        .catch(() => {});
    }
    onNavigateNode?.(m.sourceNodeId, m.blockId || null);
  }

  /* ── 过期知识动作 ── */
  function toggleStaleCheck(nodeId: string) {
    setCheckedStaleIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }

  async function reverifyNodes(nodeIds: string[]) {
    if (nodeIds.length === 0) return;
    setActionLoading(true);
    setActionError(null);
    try {
      const res = await callOp<{ updated: number; reviewDueAt: string }>(
        "inbox.reverifyStale",
        { nodeIds, extendDays },
        token,
      );
      const dueStr = new Date(res.reviewDueAt).toLocaleDateString("zh-CN");
      setNotice(`已完成 ${res.updated} 篇页面的复盘确认，重新签署为「已验证」，下次复盘限期顺延至 ${dueStr}。`);
      onApplied?.();
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  /* ── 失败任务动作 ── */
  async function undoFailedTask(task: FailedTaskInboxItem) {
    setActionLoading(true);
    setActionError(null);
    try {
      const res = await callOp<{ reverted: number; skipped: number }>(
        "session.undo",
        { sessionId: task.sessionId },
        token,
      );
      setNotice(
        `已一键回滚失败任务「${task.title}」的 ${res.reverted} 处变更${
          res.skipped > 0 ? `（跳过 ${res.skipped} 处不可逆变更）` : ""
        }，并自动归档该告警。`,
      );
      onApplied?.();
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  async function ackFailedTasks(sessionIds?: string[]) {
    setActionLoading(true);
    setActionError(null);
    try {
      const payload = sessionIds ? { sessionIds } : { all: true };
      const res = await callOp<{ updated: number }>("inbox.ackFailedTask", payload, token);
      setNotice(
        sessionIds
          ? "已确认归档该失败任务。"
          : `已将 ${res.updated} 条失败任务全部确认归档。`,
      );
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  const isSelectable = selectedProposal?.status === "open" && allUnitIds.length >= 2;
  const isPartialSelection =
    isSelectable && selectedUnits.size > 0 && selectedUnits.size < allUnitIds.length;
  const isNoneSelected = isSelectable && selectedUnits.size === 0;
  const visibleCheckedStaleIds = useMemo(
    () => filteredStaleNodes.filter((s) => checkedStaleIds.has(s.nodeId)).map((s) => s.nodeId),
    [filteredStaleNodes, checkedStaleIds],
  );
  const allStaleChecked =
    filteredStaleNodes.length > 0 && visibleCheckedStaleIds.length === filteredStaleNodes.length;
  const filteredUnreadMentionIds = useMemo(
    () => filteredMentions.filter((m) => !m.readAt).map((m) => m.id),
    [filteredMentions],
  );
  const filteredUnackedSessionIds = useMemo(
    () => filteredFailedTasks.filter((t) => !t.acknowledgedAt).map((t) => t.sessionId),
    [filteredFailedTasks],
  );
  const selectedProposalTargetNodeId =
    selectedProposal?.targetNodeId ??
    selectedProposal?.changes.find((c) => c.targetNodeId)?.targetNodeId;

  const isFilteredBySpace = spaceFilter !== "all" && Boolean(activeFilterSpaceName);
  const hasMultipleSpaces = spaces.length > 1;
  const confirmAction = dialogState?.kind === "batch"
    ? (dialogState.action === "approve" ? "批量批准" : "批量拒绝")
    : dialogState?.kind === "force_approve" ? "强制覆盖批准" : "批准";
  const confirmMessage = dialogState?.kind === "batch"
    ? `确认${confirmAction}选中的 ${dialogState.proposals.length} 份提案${dialogState.action === "approve" ? "并应用全部变更" : ""}？`
    : dialogState?.kind === "force_approve"
      ? `原文存在并发改动，强制批准可能覆盖其他编辑。确认强制覆盖执行提案「${dialogState.proposal.title}」？`
      : `确认批准提案「${dialogState?.proposal.title ?? ""}」？`;

  return (
    <section className={styles.container} aria-label="收件箱" data-testid="inbox-workbench">
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <h2>收件箱</h2>
          {!loading && !loadError && (
            <span
              className={styles.badge}
              data-testid="inbox-header-badge"
              aria-label={`${displayCounts.total} 条待处理`}
            >
              {displayCounts.total}
            </span>
          )}
        </div>
        <div className={styles.headerActions}>
          {!loading && !loadError && hasMultipleSpaces && (
            <select
              id="inbox-space-filter"
              name="inboxSpaceFilter"
              className={styles.spaceSelect}
              aria-label="按空间筛选收件箱"
              data-testid="inbox-space-filter"
              value={spaceFilter}
              onChange={(e) => {
                setSpaceFilter(e.target.value);
                setCheckedProposalIds(new Set());
                setSelectedProposalId(null);
                setSelectedMentionId(null);
                setSelectedStaleNodeId(null);
                setSelectedSessionId(null);
                setMobilePane("list");
              }}
            >
              <option value="all">全部空间（{counts.total}）</option>
              {orderedSpaceOptions.map((sp) => (
                <option key={sp.id} value={sp.id}>
                  {sp.name}{sp.isCurrent ? "（当前空间）" : ""}
                </option>
              ))}
            </select>
          )}
        </div>
      </header>

      {loading ? (
        <p className={styles.loading}>加载中…</p>
      ) : loadError ? (
        <div className={styles.errorWrap}>
          <p className={styles.error}>{loadError}</p>
          <Button variant="secondary" size="sm" onClick={() => void loadAll(true)} type="button">
            重试
          </Button>
        </div>
      ) : (
        <>

      {/* 收件箱分栏 */}
      <div className={styles.categoryBar} role="tablist" aria-label="收件箱分类">
        {(
          [
            { id: "proposals", label: "待批提案", count: displayCounts.proposals },
            { id: "memories", label: "记忆", count: displayCounts.memoryCandidates ?? 0 },
            { id: "mentions", label: "提及", count: displayCounts.mentions },
            { id: "stale", label: "过期知识", count: displayCounts.stale },
            { id: "failedTasks", label: "失败任务", count: displayCounts.failedTasks },
          ] as const
        ).map((tab) => (
          <Button variant="ghost" size="sm"
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={category === tab.id}
            className={styles.categoryTab}
            data-active={category === tab.id || undefined}
            onClick={() => {
              setCategory(tab.id);
              setActionError(null);
              setMobilePane("list");
            }}
          >
            <span>{tab.label}</span>
            <span className={styles.categoryCount}>
              {tab.count}
            </span>
          </Button>
        ))}
      </div>

      {category === "memories" && (
        <MemoryInboxSection
          token={token}
          spaces={spaces}
          activeSpaceId={activeSpaceId}
          initialMemoryState={initialMemoryState}
          spaceFilter={spaceFilter}
          getNodePath={getNodePath}
          onNavigateNode={onNavigateNode}
          refreshVersion={memoryRefreshVersion + tagRefreshVersion}
          onMutated={onMemoryMutated}
        />
      )}

      {/* 各分栏上下文筛选与批量操作工具条 */}
      {category === "proposals" && (
        <div className={styles.subBar}>
          <div className={styles.filterTabs} role="tablist" aria-label="提案状态筛选">
            <Button variant="ghost" size="sm"
              type="button"
              role="tab"
              aria-selected={proposalFilter === "open"}
              className={styles.filterTab}
              data-active={proposalFilter === "open" || undefined}
              onClick={() => {
                setProposalFilter("open");
                setSelectedProposalId(null);
                setMobilePane("list");
              }}
            >
              待处理
            </Button>
            <Button variant="ghost" size="sm"
              type="button"
              role="tab"
              aria-selected={proposalFilter === "resolved"}
              className={styles.filterTab}
              data-active={proposalFilter === "resolved" || undefined}
              onClick={() => {
                setProposalFilter("resolved");
                setSelectedProposalId(null);
                setMobilePane("list");
              }}
            >
              已处理
            </Button>
          </div>
          {proposalFilter === "open" && selectedForBatch.length > 0 && (
            <div className={styles.subActions}>
              <span className={styles.subSummary}>已选 {selectedForBatch.length} 份</span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={actionLoading || selectedForBatch.some((proposal) => proposal.stale)}
                title={selectedForBatch.some((proposal) => proposal.stale) ? "存在冲突的提案请逐份审阅" : undefined}
                onClick={() => setDialogState({ kind: "batch", action: "approve", proposals: selectedForBatch })}
              >
                批量批准
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={actionLoading}
                onClick={() => setDialogState({ kind: "batch", action: "reject", proposals: selectedForBatch })}
              >
                批量拒绝
              </Button>
            </div>
          )}
          {!isMobile && <span className={styles.subSummary}>↑ / K 上一条 · ↓ / J 下一条</span>}
        </div>
      )}

      {category === "mentions" && (
        <div className={styles.subBar}>
          <div className={styles.filterTabs} role="tablist" aria-label="提及筛选">
            <Button variant="ghost" size="sm"
              type="button"
              role="tab"
              aria-selected={mentionFilter === "unread"}
              className={styles.filterTab}
              data-active={mentionFilter === "unread" || undefined}
              onClick={() => {
                setMentionFilter("unread");
                setSelectedMentionId(null);
              }}
            >
              未读 ({displayCounts.mentions})
            </Button>
            <Button variant="ghost" size="sm"
              type="button"
              role="tab"
              aria-selected={mentionFilter === "all"}
              className={styles.filterTab}
              data-active={mentionFilter === "all" || undefined}
              onClick={() => {
                setMentionFilter("all");
                setSelectedMentionId(null);
              }}
            >
              全部 ({filteredMentions.length})
            </Button>
          </div>
          <Button
            type="button"
            variant="secondary" size="sm"
            disabled={actionLoading || displayCounts.mentions === 0}
            onClick={() =>
              void markMentionRead(
                spaceFilter === "all" ? undefined : filteredUnreadMentionIds,
              )
            }
          >
            {isFilteredBySpace ? "当前空间标为已读" : "全部标为已读"}
          </Button>
        </div>
      )}

      {category === "stale" && (
        <div className={styles.subBar}>
          <label className={styles.batchCheckLabel}>
            <input
              type="checkbox"
              className={styles.checkbox}
              checked={allStaleChecked}
              disabled={filteredStaleNodes.length === 0}
              onChange={(e) => {
                if (e.target.checked) {
                  setCheckedStaleIds((prev) => {
                    const next = new Set(prev);
                    for (const s of filteredStaleNodes) next.add(s.nodeId);
                    return next;
                  });
                } else {
                  setCheckedStaleIds((prev) => {
                    const next = new Set(prev);
                    for (const s of filteredStaleNodes) next.delete(s.nodeId);
                    return next;
                  });
                }
              }}
            />
            <span>
              已选 {visibleCheckedStaleIds.length} / {filteredStaleNodes.length} 篇
            </span>
          </label>
          <div className={styles.subActions}>
            <label className={styles.selectLabel}>
              <span>顺延</span>
              <select
                className={styles.daysSelect}
                value={extendDays}
                onChange={(e) => setExtendDays(Number(e.target.value))}
                aria-label="复盘顺延天数"
              >
                <option value={30}>30 天</option>
                <option value={90}>90 天</option>
                <option value={180}>180 天</option>
              </select>
            </label>
            <Button
              type="button"
              variant="primary" size="sm"
              disabled={actionLoading || visibleCheckedStaleIds.length === 0}
              onClick={() => void reverifyNodes(visibleCheckedStaleIds)}
            >
              批量复盘确认 ({visibleCheckedStaleIds.length})
            </Button>
          </div>
        </div>
      )}

      {category === "failedTasks" && (
        <div className={styles.subBar}>
          <div className={styles.filterTabs} role="tablist" aria-label="失败任务筛选">
            <Button variant="ghost" size="sm"
              type="button"
              role="tab"
              aria-selected={failedFilter === "unacked"}
              className={styles.filterTab}
              data-active={failedFilter === "unacked" || undefined}
              onClick={() => {
                setFailedFilter("unacked");
                setSelectedSessionId(null);
              }}
            >
              待处理 ({displayCounts.failedTasks})
            </Button>
            <Button variant="ghost" size="sm"
              type="button"
              role="tab"
              aria-selected={failedFilter === "all"}
              className={styles.filterTab}
              data-active={failedFilter === "all" || undefined}
              onClick={() => {
                setFailedFilter("all");
                setSelectedSessionId(null);
              }}
            >
              全部 ({filteredFailedTasks.length})
            </Button>
          </div>
          <Button
            type="button"
            variant="secondary" size="sm"
            disabled={actionLoading || displayCounts.failedTasks === 0}
            onClick={() =>
              void ackFailedTasks(
                spaceFilter === "all" ? undefined : filteredUnackedSessionIds,
              )
            }
          >
            {isFilteredBySpace ? "当前空间全部归档" : "全部确认归档"}
          </Button>
        </div>
      )}

      {notice && (
        <div className={styles.notice} role="status">
          <span>{notice}</span>
          <Button variant="ghost" size="sm"
            className={styles.noticeClose}
            onClick={() => setNotice(null)}
            aria-label="关闭提示"
            type="button"
          >
            <XIcon />
          </Button>
        </div>
      )}

      {actionError && (
        <div className={styles.actionError} role="alert">
          <span>{actionError}</span>
          <Button variant="ghost" size="sm"
            className={styles.noticeClose}
            onClick={() => setActionError(null)}
            aria-label="关闭错误提示"
            type="button"
          >
            <XIcon />
          </Button>
        </div>
      )}

      {/* ────────────── 1. 待批提案 ────────────── */}
      {category === "proposals" &&
        (activeProposals.length === 0 ? (
          <EmptyState>
            <div className={styles.emptyActionWrap}>
              <span>
                {isFilteredBySpace
                  ? proposalFilter === "open"
                    ? `空间「${activeFilterSpaceName}」暂无待审批提案`
                    : `空间「${activeFilterSpaceName}」暂无已处理提案记录`
                  : proposalFilter === "open"
                    ? "暂无待审批提案"
                    : "暂无已处理提案记录"}
              </span>
              {isFilteredBySpace &&
                (proposalFilter === "open" ? openProposals.length : resolvedProposals.length) > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSpaceFilter("all")}
                  >
                    查看全部空间（
                    {proposalFilter === "open" ? openProposals.length : resolvedProposals.length}）
                  </Button>
                )}
            </div>
          </EmptyState>
        ) : (
          <div className={styles.layout} data-mobile-pane={isMobile ? mobilePane : undefined}>
            <ul className={styles.list} ref={proposalListRef} aria-label="提案列表">
              {activeProposals.map((p) => {
                const spaceLabel = formatProposalSpaceLabel(p);
                const swiping = swipeState?.id === p.id ? swipeState.dx : 0;
                const swipeDir = swiping > 0 ? "approve" : swiping < 0 ? "reject" : undefined;
                const swipeReady = Math.abs(swiping) >= 84;
                const card = (
                  <div
                    className={styles.itemCard}
                    style={swiping !== 0 ? { transform: `translateX(${swiping}px)` } : undefined}
                    data-swiping={swiping !== 0 ? "true" : undefined}
                    onClick={() => {
                      if (ignoreNextClickRef.current) return;
                      setSelectedProposalId(p.id);
                      if (isMobile) setMobilePane("detail");
                    }}
                    onTouchStart={(e) => handleSwipeStart(p, e)}
                    onTouchMove={(e) => handleSwipeMove(p, e)}
                    onTouchEnd={() => handleSwipeEnd(p)}
                    onTouchCancel={() => {
                      swipeTrackRef.current = null;
                      setSwipeState(null);
                    }}
                  >
                    <div className={styles.itemHeader}>
                      <h3 className={styles.itemTitle}>
                        <button type="button" className={styles.itemButton} data-control-kind="card"
                          aria-current={p.id === selectedProposal?.id ? "true" : undefined}
                          title="↑ / K 上一条，↓ / J 下一条">{p.title}</button>
                      </h3>
                      {p.status === "open" && p.stale && (
                        <span className={styles.staleMiniTag} data-testid="inbox-item-stale">
                          存在冲突
                        </span>
                      )}
                      {p.reviews && p.reviews.length > 0 && (
                        <span
                          className={styles.criticMiniTag}
                          data-verdict={p.reviews[0]!.verdict}
                          data-testid="inbox-item-critic"
                        >
                          {CRITIC_VERDICT_LABEL[p.reviews[0]!.verdict] ?? p.reviews[0]!.verdict}
                        </span>
                      )}
                      {p.status === "open" ? (
                        <span
                          className={styles.risk}
                          data-level={p.riskClass}
                          title={
                            p.riskClass > p.baseRisk
                              ? `由 L${p.baseRisk} 自动抬升${p.riskReasons.length ? `：${p.riskReasons.join("；")}` : ""}`
                              : p.riskReasons.length
                                ? p.riskReasons.join("；")
                                : undefined
                          }
                        >
                          {p.riskClass > p.baseRisk ? `L${p.baseRisk}→L${p.riskClass}` : `L${p.riskClass}`}
                        </span>
                      ) : (
                        <StatusTag status={p.status}>
                          {STATUS_LABEL[p.status] ?? p.status}
                        </StatusTag>
                      )}
                    </div>
                    {p.rationale && <p className={styles.rationale}>{p.rationale}</p>}
                    <div className={styles.itemFoot}>
                      <p className={styles.time}>
                        <span className={styles.spaceChip} data-testid="inbox-item-space">{spaceLabel}</span>
                        <span>{p.authorName} · {formatRelativeTimeZh(p.reviewedAt ?? p.createdAt)}</span>
                      </p>
                      {p.status === "open" && (
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          aria-label={`选择提案 ${p.title}`}
                          checked={checkedProposalIds.has(p.id)}
                          disabled={actionLoading}
                          onClick={(event) => event.stopPropagation()}
                          onChange={(event) => toggleProposalForBatch(p.id, event.target.checked)}
                          onTouchStart={(event) => event.stopPropagation()}
                        />
                      )}
                    </div>
                  </div>
                );
                return (
                  <li
                    key={p.id}
                    data-proposal-id={p.id}
                    className={p.status === "open" && isMobile ? `${styles.item} ${styles.swipeRow}` : styles.item}
                    data-selected={selectedProposal?.id === p.id || undefined}
                  >
                    {p.status === "open" && isMobile && (
                      <div
                        className={styles.swipeBackdrop}
                        data-dir={swipeDir}
                        data-ready={swipeReady ? "true" : undefined}
                        aria-hidden="true"
                      >
                        <span className={styles.swipeCueApprove}>松开批准</span>
                        <span className={styles.swipeCueReject}>松开驳回</span>
                      </div>
                    )}
                    {card}
                  </li>
                );
              })}
            </ul>

            {selectedProposal && (
              <div className={styles.detail} ref={detailRef}>
                {isMobile && (
                  <button
                    type="button"
                    className={styles.mobileBackBtn}
                    data-testid="inbox-mobile-back"
                    onClick={() => setMobilePane("list")}
                  >
                    ← 返回提案列表
                  </button>
                )}
                <div className={styles.reviewHeader}>
                  <h3>{selectedProposal.title}</h3>
                  <div className={styles.reviewActions}>
                    {selectedProposal.status === "open" && (
                      <>
                        {isPartialSelection ? (
                          <Button
                            type="button"
                            variant="primary" size="sm"
                            onClick={() => void approvePartial(selectedProposal)}
                            disabled={actionLoading}
                          >
                            接受所选（{selectedUnits.size} / {allUnitIds.length}）
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="primary" size="sm"
                            onClick={() => void approveFull(selectedProposal)}
                            disabled={actionLoading || isNoneSelected}
                          >
                            {isNoneSelected ? "请至少勾选 1 项" : "批准"}
                          </Button>
                        )}
                        {selectedProposal.stale && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            className={styles.forceApproveBtn}
                            data-testid="proposal-force-approve-btn"
                            onClick={() =>
                              setDialogState({
                                kind: "force_approve",
                                proposal: selectedProposal,
                                partial: isPartialSelection,
                              })
                            }
                            disabled={actionLoading || isNoneSelected}
                          >
                            仍强制覆盖批准
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="danger" size="sm"
                          className={styles.rejectBtn}
                          onClick={() => rejectProposal(selectedProposal.id, selectedProposal.title)}
                          disabled={actionLoading}
                        >
                          拒绝
                        </Button>
                      </>
                    )}
                    {selectedProposalTargetNodeId && onNavigateNode && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={styles.openDocBtn}
                        onClick={() => onNavigateNode(selectedProposalTargetNodeId)}
                      >
                        <span>打开原文档</span>
                        <ArrowUpRightIcon />
                      </Button>
                    )}
                  </div>
                </div>
                <dl className={styles.meta}>
                  {selectedProposal.status !== "open" && (
                    <>
                      <dt>处理结果</dt>
                      <dd>
                        <StatusTag status={selectedProposal.status}>
                          {STATUS_LABEL[selectedProposal.status] ?? selectedProposal.status}
                        </StatusTag>
                      </dd>
                    </>
                  )}
                  <dt>所属空间</dt>
                  <dd data-testid="inbox-detail-space">
                    {formatProposalSpaceLabel(selectedProposal, "工作空间")}
                  </dd>
                  <dt>风险等级</dt>
                  <dd className={styles.riskMeta}>
                    <div className={styles.riskHeadline}>
                      <span className={styles.risk} data-level={selectedProposal.riskClass}>
                        L{selectedProposal.riskClass}
                      </span>
                      {selectedProposal.riskClass > selectedProposal.baseRisk && (
                        <span className={styles.riskElevated}>
                          由 L{selectedProposal.baseRisk} 自动抬升
                        </span>
                      )}
                    </div>
                    {selectedProposal.riskReasons.length > 0 && (
                      <ul className={styles.riskReasons} aria-label="风险判定依据">
                        {selectedProposal.riskReasons.map((reason, idx) => (
                          <li key={idx} className={styles.riskReasonTag}>
                            {reason}
                          </li>
                        ))}
                      </ul>
                    )}
                  </dd>
                  <dt>提交人</dt>
                  <dd>{selectedProposal.authorName}</dd>
                  <dt>提交时间</dt>
                  <dd>{new Date(selectedProposal.createdAt).toLocaleString("zh-CN")}</dd>
                  {selectedProposal.reviewerName && (
                    <>
                      <dt>审批人</dt>
                      <dd>{selectedProposal.reviewerName}</dd>
                    </>
                  )}
                  {selectedProposal.reviewedAt && (
                    <>
                      <dt>处理时间</dt>
                      <dd>{new Date(selectedProposal.reviewedAt).toLocaleString("zh-CN")}</dd>
                    </>
                  )}
                  {selectedProposal.rationale && (
                    <>
                      <dt>理由</dt>
                      <dd>{selectedProposal.rationale}</dd>
                    </>
                  )}
                  {selectedProposal.rejectReason && (
                    <>
                      <dt>{selectedProposal.status === "partial" ? "跳过说明" : "驳回理由"}</dt>
                      <dd>{selectedProposal.rejectReason}</dd>
                    </>
                  )}
                </dl>

                {selectedProposal.status === "open" ? (
                  <>
                    {selectedProposal.stale && (
                      <div
                        className={styles.staleBanner}
                        role="alert"
                        data-testid="proposal-stale-banner"
                      >
                        <div className={styles.staleBannerHead}>
                          <strong className={styles.staleBannerTitle}>
                            原文在提案期间已被修改，存在并发冲突
                          </strong>
                        </div>
                        <p className={styles.staleBannerDesc}>
                          目标文档在提案提交后发生了并发编辑
                          {selectedProposal.staleConflicts && selectedProposal.staleConflicts.length > 0
                            ? `（涉及 ${selectedProposal.staleConflicts.length} 篇文档，${
                                selectedProposal.staleConflicts.reduce(
                                  (sum, c) => sum + c.blockIds.length,
                                  0,
                                )
                              } 个冲突块）`
                            : ""}
                          。直接批准会被安全拦截以防覆盖新内容；建议先打开原文档核对或驳回让 Agent 重新生成。若确认无需保留并发改动，可使用上方操作栏强制覆盖批准。
                        </p>
                      </div>
                    )}

                    <ProposalReviewsSection reviews={selectedProposal.reviews} />

                    <ProposalDiff
                      changes={selectedProposal.changes}
                      getNodePath={getNodePath}
                      selectable={isSelectable}
                      totalUnits={allUnitIds.length}
                      selectedUnits={selectedUnits}
                      onToggleUnit={toggleUnit}
                      onToggleGroup={toggleGroup}
                      onSelectAll={() => setSelectedUnits(new Set(allUnitIds))}
                      onClearAll={() => setSelectedUnits(new Set())}
                    />

                    {isPartialSelection && (
                      <div className={styles.partialBox}>
                        <label className={styles.partialLabel} htmlFor="partial-accept-note">
                          部分接受说明（可选，回传给 {selectedProposal.authorName} 说明跳过其余{" "}
                          {allUnitIds.length - selectedUnits.size} 项的原因）
                        </label>
                        <input
                          id="partial-accept-note"
                          type="text"
                          className={styles.partialInput}
                          placeholder="例如：保留原有背景与敏感列，先执行其余更新…"
                          value={partialNote}
                          onChange={(e) => setPartialNote(e.target.value)}
                          maxLength={500}
                        />
                      </div>
                    )}

                  </>
                ) : (
                  <>
                    <ProposalReviewsSection reviews={selectedProposal.reviews} />
                    {selectedProposal.resolution && (
                      <ProposalResolutionView resolution={selectedProposal.resolution} />
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        ))}

      {/* ────────────── 2. 提及 ────────────── */}
      {category === "mentions" &&
        (visibleMentions.length === 0 ? (
          <EmptyState>
            <div className={styles.emptyActionWrap}>
              <span>
                {isFilteredBySpace
                  ? mentionFilter === "unread"
                    ? `空间「${activeFilterSpaceName}」暂无未读提及`
                    : `空间「${activeFilterSpaceName}」暂无提及记录`
                  : mentionFilter === "unread"
                    ? "没有未读提及。队友或 Agent 在文档中 @你 时会出现在这里。"
                    : "暂无提及记录"}
              </span>
              {isFilteredBySpace &&
                (mentionFilter === "unread" ? counts.mentions : mentions.length) > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSpaceFilter("all")}
                  >
                    查看全部空间（{mentionFilter === "unread" ? counts.mentions : mentions.length}）
                  </Button>
                )}
            </div>
          </EmptyState>
        ) : (
          <div className={styles.layout} data-mobile-pane={isMobile ? mobilePane : undefined}>
            <ul className={styles.list}>
              {visibleMentions.map((m) => (
                <li
                  key={m.id}
                  className={styles.item}
                  data-selected={selectedMention?.id === m.id || undefined}
                  onClick={() => {
                    setSelectedMentionId(m.id);
                    if (isMobile) setMobilePane("detail");
                  }}
                >
                  <div className={styles.itemHeader}>
                    {!m.readAt && <span className={styles.unreadDot} aria-label="未读" />}
                    <h3 className={styles.itemTitle}>
                      <button type="button" className={styles.itemButton} data-control-kind="card">{m.sourceTitle}</button>
                    </h3>
                    <StatusTag status={m.readAt ? "read" : "unread"}>
                      {m.readAt ? "已读" : "未读"}
                    </StatusTag>
                  </div>
                  {m.snippet && <p className={styles.rationale}>{m.snippet}</p>}
                  <p className={styles.time}>
                    <span className={styles.spaceChip} data-testid="inbox-item-space">
                      {m.spaceName}
                    </span>
                    {m.authorKind === "agent" && <span className={styles.agentMiniTag}>AI</span>}
                    <span>
                      {m.authorName} · {formatRelativeTimeZh(m.updatedAt)}
                    </span>
                  </p>
                </li>
              ))}
            </ul>

            {selectedMention && (
              <div className={styles.detail}>
                {isMobile && (
                  <button
                    type="button"
                    className={styles.mobileBackBtn}
                    data-testid="inbox-mobile-back"
                    onClick={() => setMobilePane("list")}
                  >
                    ← 返回列表
                  </button>
                )}
                <h3>{selectedMention.sourceTitle}</h3>
                <dl className={styles.meta}>
                  <dt>状态</dt>
                  <dd>
                    <StatusTag status={selectedMention.readAt ? "read" : "unread"}
                    >
                      {selectedMention.readAt ? "已读" : "未读"}
                    </StatusTag>
                  </dd>
                  <dt>提及人</dt>
                  <dd>
                    {selectedMention.authorKind === "agent" && (
                      <span className={styles.agentMiniTag}>AI</span>
                    )}
                    {selectedMention.authorName}
                  </dd>
                  <dt>所属空间</dt>
                  <dd>{selectedMention.spaceName}</dd>
                  <dt>更新时间</dt>
                  <dd>{new Date(selectedMention.updatedAt).toLocaleString("zh-CN")}</dd>
                </dl>

                <div className={styles.quoteCard}>
                  <div className={styles.cardLabel}>提及所在段落摘录</div>
                  <p className={styles.quoteText}>
                    {selectedMention.snippet || "（该段落无纯文本内容）"}
                  </p>
                </div>

                <div className={styles.actions}>
                  {onNavigateNode && (
                    <Button
                      type="button"
                      variant="secondary" size="sm"
                      onClick={() => void openMentionDoc(selectedMention)}
                      disabled={actionLoading}
                    >
                      打开原文档
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="secondary" size="sm"
                    onClick={() =>
                      void markMentionRead([selectedMention.id], Boolean(selectedMention.readAt))
                    }
                    disabled={actionLoading}
                  >
                    {selectedMention.readAt ? "标为未读" : "标为已读"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        ))}

      {/* ────────────── 3. 过期知识 ────────────── */}
      {category === "stale" &&
        (filteredStaleNodes.length === 0 ? (
          <EmptyState>
            <div className={styles.emptyActionWrap}>
              <span>
                {isFilteredBySpace
                  ? `空间「${activeFilterSpaceName}」暂无过期知识`
                  : "暂无过期知识。到达复盘限期或人工标记过期的页面会在此汇总提醒。"}
              </span>
              {isFilteredBySpace && staleNodes.length > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setSpaceFilter("all")}
                >
                  查看全部空间（{staleNodes.length}）
                </Button>
              )}
            </div>
          </EmptyState>
        ) : (
          <div className={styles.layout} data-mobile-pane={isMobile ? mobilePane : undefined}>
            <ul className={styles.list}>
              {filteredStaleNodes.map((s) => (
                <li
                  key={s.nodeId}
                  className={styles.item}
                  data-selected={selectedStale?.nodeId === s.nodeId || undefined}
                  onClick={() => {
                    setSelectedStaleNodeId(s.nodeId);
                    if (isMobile) setMobilePane("detail");
                  }}
                >
                  <div className={styles.itemHeader}>
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={checkedStaleIds.has(s.nodeId)}
                      onChange={() => toggleStaleCheck(s.nodeId)}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`选择「${s.title}」`}
                    />
                    <h3 className={styles.itemTitle}>
                      <button type="button" className={styles.itemButton} data-control-kind="card">{s.title}</button>
                    </h3>
                    <StatusTag status="stale">
                      已过期
                    </StatusTag>
                  </div>
                  <p className={styles.rationale}>{s.reason}</p>
                  <p className={styles.time}>
                    <span className={styles.spaceChip} data-testid="inbox-item-space">
                      {s.spaceName}
                    </span>
                    <span>
                      {s.backlinkCount > 0 ? `被引用 ${s.backlinkCount} 处 · ` : ""}
                      {formatRelativeTimeZh(s.updatedAt)}
                    </span>
                  </p>
                </li>
              ))}
            </ul>

            {selectedStale && (
              <div className={styles.detail}>
                {isMobile && (
                  <button
                    type="button"
                    className={styles.mobileBackBtn}
                    data-testid="inbox-mobile-back"
                    onClick={() => setMobilePane("list")}
                  >
                    ← 返回列表
                  </button>
                )}
                <h3>{selectedStale.title}</h3>
                <div className={styles.warnCard}>
                  <div className={styles.cardLabel}>过期提醒原因</div>
                  <p className={styles.cardText}>{selectedStale.reason}</p>
                </div>

                <dl className={styles.meta}>
                  <dt>所属空间</dt>
                  <dd>{selectedStale.spaceName}</dd>
                  <dt>引用影响</dt>
                  <dd>
                    {selectedStale.backlinkCount > 0
                      ? `当前被 ${selectedStale.backlinkCount} 篇文档引用，建议优先核对准确性`
                      : "暂无其他文档引用"}
                  </dd>
                  <dt>上次验证</dt>
                  <dd>
                    {selectedStale.verifiedByName
                      ? `${selectedStale.verifiedByName}${
                          selectedStale.verifiedAt
                            ? `（${new Date(selectedStale.verifiedAt).toLocaleDateString("zh-CN")}）`
                            : ""
                        }`
                      : "未记录"}
                  </dd>
                  <dt>原复盘期</dt>
                  <dd>
                    {selectedStale.reviewDueAt
                      ? new Date(selectedStale.reviewDueAt).toLocaleDateString("zh-CN")
                      : "人工标记为过期"}
                  </dd>
                  <dt>最近修改</dt>
                  <dd>
                    {selectedStale.updatedByName} ·{" "}
                    {new Date(selectedStale.updatedAt).toLocaleString("zh-CN")}
                  </dd>
                </dl>

                <div className={styles.actions}>
                  <Button
                    type="button"
                    variant="primary" size="sm"
                    onClick={() => void reverifyNodes([selectedStale.nodeId])}
                    disabled={actionLoading}
                  >
                    复盘确认并顺延 {extendDays} 天
                  </Button>
                  {onNavigateNode && (
                    <Button
                      type="button"
                      variant="secondary" size="sm"
                      onClick={() => onNavigateNode(selectedStale.nodeId)}
                      disabled={actionLoading}
                    >
                      打开页面核对正文
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        ))}

      {/* ────────────── 4. 失败任务 ────────────── */}
      {category === "failedTasks" &&
        (visibleFailedTasks.length === 0 ? (
          <EmptyState>
            <div className={styles.emptyActionWrap}>
              <span>
                {isFilteredBySpace
                  ? failedFilter === "unacked"
                    ? `空间「${activeFilterSpaceName}」暂无待处理的失败任务`
                    : `空间「${activeFilterSpaceName}」暂无失败任务记录`
                  : failedFilter === "unacked"
                    ? "没有待处理的失败任务。Agent 会话异常中断时会在此汇总告警。"
                    : "暂无失败任务记录"}
              </span>
              {isFilteredBySpace &&
                (failedFilter === "unacked" ? counts.failedTasks : failedTasks.length) > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSpaceFilter("all")}
                  >
                    查看全部空间（{failedFilter === "unacked" ? counts.failedTasks : failedTasks.length}）
                  </Button>
                )}
            </div>
          </EmptyState>
        ) : (
          <div className={styles.layout} data-mobile-pane={isMobile ? mobilePane : undefined}>
            <ul className={styles.list}>
              {visibleFailedTasks.map((t) => (
                <li
                  key={t.sessionId}
                  className={styles.item}
                  data-selected={selectedTask?.sessionId === t.sessionId || undefined}
                  onClick={() => {
                    setSelectedSessionId(t.sessionId);
                    if (isMobile) setMobilePane("detail");
                  }}
                >
                  <div className={styles.itemHeader}>
                    <h3 className={styles.itemTitle}>
                      <button type="button" className={styles.itemButton} data-control-kind="card">{t.title}</button>
                    </h3>
                    <StatusTag status={t.acknowledgedAt ? "acked" : "failed"}
                    >
                      {t.acknowledgedAt ? "已归档" : "失败告警"}
                    </StatusTag>
                  </div>
                  <p className={styles.rationale}>{t.errorMessage}</p>
                  <p className={styles.time}>
                    <span className={styles.spaceChip} data-testid="inbox-item-space">
                      {t.spaceName ?? "全局任务"}
                    </span>
                    <span className={styles.agentMiniTag}>AI</span>
                    <span>
                      {t.agentName}
                      {t.reversibleChangeCount > 0 && !t.acknowledgedAt
                        ? ` · 含 ${t.reversibleChangeCount} 处可撤变更`
                        : ""}{" "}
                      · {formatRelativeTimeZh(t.failedAt)}
                    </span>
                  </p>
                </li>
              ))}
            </ul>

            {selectedTask && (
              <div className={styles.detail}>
                {isMobile && (
                  <button
                    type="button"
                    className={styles.mobileBackBtn}
                    data-testid="inbox-mobile-back"
                    onClick={() => setMobilePane("list")}
                  >
                    ← 返回列表
                  </button>
                )}
                <h3>{selectedTask.title}</h3>
                <div className={styles.errorCard}>
                  <div className={styles.cardLabel}>任务异常中止原因</div>
                  <p className={styles.cardText}>{selectedTask.errorMessage}</p>
                  {selectedTask.failedOp && (
                    <p className={styles.cardSubText}>
                      中断于操作：{OP_LABEL[selectedTask.failedOp] ?? selectedTask.failedOp}（
                      <code>{selectedTask.failedOp}</code>）
                    </p>
                  )}
                </div>

                <dl className={styles.meta}>
                  <dt>处理状态</dt>
                  <dd>
                    <StatusTag status={selectedTask.acknowledgedAt ? "acked" : "failed"}
                    >
                      {selectedTask.acknowledgedAt ? "已确认归档" : "待处理"}
                    </StatusTag>
                  </dd>
                  <dt>所属空间</dt>
                  <dd data-testid="inbox-detail-space">
                    {selectedTask.spaceName ?? "工作空间（全局任务）"}
                  </dd>
                  <dt>执行主体</dt>
                  <dd>
                    <span className={styles.agentMiniTag}>AI</span>
                    {selectedTask.agentName}（@{selectedTask.agentHandle}）
                  </dd>
                  <dt>涉及页面</dt>
                  <dd>
                    {selectedTask.targetNodeId && selectedTask.targetNodeTitle ? (
                      onNavigateNode ? (
                        <Button
                          type="button"
                          variant="ghost" size="sm"
                          onClick={() => onNavigateNode(selectedTask.targetNodeId!)}
                        >
                          {selectedTask.targetNodeTitle}
                        </Button>
                      ) : (
                        selectedTask.targetNodeTitle
                      )
                    ) : (
                      "未关联具体页面"
                    )}
                  </dd>
                  <dt>可逆写入</dt>
                  <dd>
                    {selectedTask.reversibleChangeCount > 0
                      ? `该会话在失败前已写入 ${selectedTask.reversibleChangeCount} 处可逆变更，可一键完整撤回`
                      : "未产生已落库的可逆写操作"}
                  </dd>
                  <dt>失败时间</dt>
                  <dd>{new Date(selectedTask.failedAt).toLocaleString("zh-CN")}</dd>
                  {selectedTask.acknowledgedAt && (
                    <>
                      <dt>归档记录</dt>
                      <dd>
                        {selectedTask.acknowledgedByName ?? "人工确认"} ·{" "}
                        {new Date(selectedTask.acknowledgedAt).toLocaleString("zh-CN")}
                      </dd>
                    </>
                  )}
                </dl>

                <div className={styles.actions}>
                  {!selectedTask.acknowledgedAt && selectedTask.reversibleChangeCount > 0 && (
                    <Button
                      type="button"
                      variant="secondary" size="sm"
                      onClick={() => void undoFailedTask(selectedTask)}
                      disabled={actionLoading}
                    >
                      一键回滚会话变更（{selectedTask.reversibleChangeCount} 处）
                    </Button>
                  )}
                  {!selectedTask.acknowledgedAt && (
                    <Button
                      type="button"
                      variant="secondary" size="sm"
                      onClick={() => void ackFailedTasks([selectedTask.sessionId])}
                      disabled={actionLoading}
                    >
                      确认归档
                    </Button>
                  )}
                  {selectedTask.targetNodeId && onNavigateNode && (
                    <Button
                      type="button"
                      variant="secondary" size="sm"
                      onClick={() => onNavigateNode(selectedTask.targetNodeId!)}
                      disabled={actionLoading}
                    >
                      查看涉及页面
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        ))}
        </>
      )}
      <ConfirmDialog
        open={dialogState !== null}
        title={`${confirmAction}提案`}
        message={confirmMessage}
        confirmLabel={`确认${confirmAction}`}
        danger={dialogState?.kind === "force_approve" || (dialogState?.kind === "batch" && dialogState.action === "reject")}
        onCancel={() => setDialogState(null)}
        onConfirm={() => {
          const cur = dialogState;
          setDialogState(null);
          if (!cur) return;
          if (cur.kind === "batch") {
            void executeBatch(cur.action, cur.proposals);
          } else if (cur.kind === "force_approve") {
            if (cur.partial) void approvePartial(cur.proposal, true);
            else void executeApproveFull(cur.proposal, true);
          } else {
            void executeApproveFull(cur.proposal, false);
          }
        }}
      />

      <Modal
        open={rejectModal !== null}
        onClose={() => setRejectModal(null)}
        title="驳回提案"
        size="sm"
        footer={
          <>
            <Button type="button" variant="default" onClick={() => setRejectModal(null)}>
              取消
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={rejectSaveAsGuideline && !rejectReason.trim()}
              data-testid="reject-proposal-confirm-btn"
              onClick={() => {
                const cur = rejectModal;
                if (!cur) return;
                if (rejectSaveAsGuideline && !rejectReason.trim()) return;
                setRejectModal(null);
                void executeRejectProposal(
                  cur.proposalId,
                  rejectReason,
                  rejectSaveAsGuideline,
                  rejectGuidelineTitle,
                );
              }}
            >
              确认驳回
            </Button>
          </>
        }
      >
        <div className={styles.rejectModalBody} data-testid="reject-proposal-modal">
          <p className={styles.rejectModalDesc}>
            可填写驳回理由，系统会回传给提交者（Agent）供其修改后重新提交。
          </p>
          <Input
            label={rejectSaveAsGuideline ? "驳回理由（将保存为空间协作准则正文，必填）" : "驳回理由（可选）"}
            placeholder="说明需要修改的原因或团队约定…"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            maxLength={500}
          />
          <label className={styles.guidelineCheckRow}>
            <input
              type="checkbox"
              className={styles.checkbox}
              checked={rejectSaveAsGuideline}
              data-testid="reject-save-guideline-checkbox"
              onChange={(e) => setRejectSaveAsGuideline(e.target.checked)}
            />
            <span>同时将驳回理由沉淀为本空间协作准则</span>
          </label>
          {rejectSaveAsGuideline && (
            <div className={styles.guidelineExtra}>
              <Input
                label="准则标题（可选）"
                placeholder={
                  rejectModal?.title
                    ? `留空自动使用：驳回规范：${rejectModal.title.slice(0, 24)}`
                    : "例如：API 文档格式规范（留空自动生成）"
                }
                value={rejectGuidelineTitle}
                onChange={(e) => setRejectGuidelineTitle(e.target.value)}
                maxLength={200}
              />
              {!rejectReason.trim() && (
                <span className={styles.guidelineHint}>
                  请先填写上方驳回理由，再确认驳回并沉淀为本空间协作准则。
                </span>
              )}
            </div>
          )}
        </div>
      </Modal>
    </section>
  );
}
