import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { Badge, Button, Checkbox, EmptyState, Input, Modal, Select, Tabs, type BadgeTone } from "@syno/ui";
import { useState, useEffect, useMemo, useCallback, useRef, type ReactNode, type TouchEvent } from "react";
import { callOp, invalidateOpCache, SynoApiError } from "../lib/api.ts";
import { SPACE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
// Keep these inbox-only formatters out of the entry chunk that already uses the common labels.
import { formatAgentTrustLevel, formatRiskEscalation, formatRiskLevel } from "../lib/domain-labels.ts?inbox";
import { AppLink } from "../router/AppLink.tsx";
import { navigate, useRoute } from "../router/router.ts";
import { ALL_SPACES, failedSessionRetryError, firstPendingCategory, inboxCategoryTabs, inboxViewRoute, readInboxView, proposalWindowCount, recordedTrustLevel, trustScopeKey } from "./inbox-view.ts";
import styles from "./ProposalInbox.module.css";
import ProposalDiff, {
  ProposalResolutionView,
  ProposalReviewsSection,
  buildProposalSelections,
  collectSelectableUnits,
  useInboxDocument,
  type ChangeDescription,
  type ProposalResolution,
  type ProposalReview,
  type ProposalStaleConflict,
} from "./ProposalDiff.tsx";
import { invalidateInboxDocuments, type InboxDocuments } from "./inbox-documents.ts";
import { operationLabel } from "./operation-labels.ts";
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

const STATUS_TONES: Record<string, BadgeTone> = {
  approved: "success", applied: "success", partial: "info", rejected: "danger",
  failed: "danger", unread: "info", stale: "warning",
};

function StatusBadge({ status, children }: { status: string; children: string }) {
  return <Badge tone={STATUS_TONES[status]}>{children}</Badge>;
}

function MetaField({ label, children, wide, testId }: {
  label: string;
  children: ReactNode;
  wide?: boolean;
  testId?: string;
}) {
  return (
    <div className={wide ? styles.metaNote : undefined}>
      <dt>{label}</dt>
      <dd data-testid={testId}>{children}</dd>
    </div>
  );
}

function RiskBadge({ riskClass, baseRisk, riskReasons }: Pick<Proposal, "riskClass" | "baseRisk" | "riskReasons">) {
  const risk = formatRiskLevel(riskClass);
  return <Badge tone={risk?.tone} title={riskReasons.join("；") || undefined}>
    {riskClass > baseRisk ? formatRiskEscalation(baseRisk, riskClass) : risk?.label ?? "未知风险"}
  </Badge>;
}

function AgentsTaskQueueLink() {
  return <AppLink to={{ kind: "agents", view: "tasks" }} className={styles.textLink}>前往人工派发任务队列 ↗</AppLink>;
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

function readableFailureText(text: string, failedOp: string | null) {
  return text.replace(/\b[a-zA-Z][\w]*\.[a-zA-Z][\w]*\b/g, (name) =>
    operationLabel(name) ?? (name === failedOp ? "该操作" : name));
}

interface ApproveResult {
  appliedCount: number;
  resolution: ProposalResolution | null;
  promoted: { agentId: string; spaceId?: string; from: number; to: number; approvals: number } | null;
}

const OPEN_PROPOSAL_LIMIT = 50;
const RECENT_PROPOSAL_LIMIT = 60;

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
  initialMemoryState,
  tagRefreshVersion = 0,
  getNodePath,
  onApplied,
  onNavigateNode,
  onCountsChange,
}: ProposalInboxProps) {
  const route = useRoute();
  const view = readInboxView(route);
  const { category, spaceFilter } = view;
  const [previousView, setPreviousView] = useState(view);
  const [memorySpaceFilter, setMemorySpaceFilter] = useState<string | null>(null);
  const [documents, setDocuments] = useState<InboxDocuments>(() => new Map());
  const [promotions, setPromotions] = useState<{ token: string; levels: Map<string, number> }>();

  const orderedSpaceOptions = useMemo(
    () => orderInboxSpaceOptions(spaces, activeSpaceId),
    [spaces, activeSpaceId],
  );
  const activeFilterSpaceName = spaces.find((space) => space.id === spaceFilter)?.name;
  const filterSpaceLabel = activeFilterSpaceName ? `${SPACE_LABEL}「${activeFilterSpaceName}」` : `链接指定的${SPACE_LABEL}`;

  function setSpaceFilter(nextSpace: string) {
    if (nextSpace === spaceFilter) return;
    navigate(inboxViewRoute(category, nextSpace), { replace: true });
  }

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
  const [recentProposalCount, setRecentProposalCount] = useState(0);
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
  const [checkedStaleIds, setCheckedStaleIds] = useState<ReadonlySet<string>>(() => new Set());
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

  if (previousView.category !== category || previousView.spaceFilter !== spaceFilter) {
    setPreviousView(view);
    setMobilePane("list");
    setActionError(null);
    setCheckedStaleIds(new Set());
    setCheckedProposalIds(new Set());
    setDialogState(null);
    setRejectModal(null);
  }
  if (category === "memories" && memorySpaceFilter !== spaceFilter) setMemorySpaceFilter(spaceFilter);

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
        callOp<{ proposals: Proposal[] }>("proposal.list", { status: "open", limit: OPEN_PROPOSAL_LIMIT }, token).catch(
          () => ({ proposals: [] as Proposal[] }),
        ),
        callOp<{ proposals: Proposal[] }>("proposal.list", { limit: RECENT_PROPOSAL_LIMIT }, token).catch(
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
      setRecentProposalCount(recentData.proposals.length);
      setCheckedStaleIds(new Set());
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

  useEffect(() => {
    if (route.kind === "inbox" && !route.category && !loading && !loadError) {
      navigate(inboxViewRoute(firstPendingCategory(displayCounts), spaceFilter), { replace: true });
    }
  }, [route, loading, loadError, displayCounts, spaceFilter]);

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

  const failureSummary = selectedTask ? readableFailureText(selectedTask.errorMessage, selectedTask.failedOp) : "";
  const failedOpLabel = selectedTask?.failedOp ? operationLabel(selectedTask.failedOp) : undefined;
  const needsTrust = category === "proposals" && Boolean(selectedProposal) || category === "failedTasks" && Boolean(selectedTask);
  const [principalTrust, setPrincipalTrust] = useState<{ token: string; levels: Map<string, number> }>();
  useEffect(() => {
    if (!needsTrust || principalTrust?.token === token) return;
    let active = true;
    void callOp<{ principals: Array<{ id: string; kind: string; trustLevel: number }> }>("principal.list", {}, token)
      .then(({ principals }) => {
        if (active) setPrincipalTrust({ token, levels: new Map(principals.filter((principal) => principal.kind === "agent")
          .map((principal) => [principal.id, principal.trustLevel])) });
      }).catch(() => {});
    return () => { active = false; };
  }, [needsTrust, principalTrust?.token, token]);
  const trustSubject = category === "proposals" && selectedProposal
    ? { agentId: selectedProposal.authorId, spaceId: spaceFilter !== ALL_SPACES ? spaceFilter
      : (selectedProposal.spaceIds?.length ?? 0) > 1 ? undefined : selectedProposal.spaceIds?.[0] ?? selectedProposal.spaceId }
    : category === "failedTasks" && selectedTask ? { agentId: selectedTask.agentId, spaceId: selectedTask.spaceId } : null;
  const trustLabel = trustSubject && formatAgentTrustLevel(recordedTrustLevel(
    promotions?.token === token ? promotions.levels : undefined,
    trustSubject.agentId, trustSubject.spaceId,
    principalTrust?.token === token ? principalTrust.levels.get(trustSubject.agentId) : undefined,
  ))?.label;

  const previewNode = category === "stale" && (!isMobile || mobilePane === "detail") ? selectedStale : null;
  const stalePreview = useInboxDocument(documents, token, previewNode?.nodeId);

  function invalidateDocuments(nodeIds?: string[]) {
    invalidateOpCache(token, ["node.get"]);
    setDocuments((previous) => invalidateInboxDocuments(previous, token, nodeIds));
  }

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

  useEffect(() => {
    if (category !== "proposals" || !selectedProposal || activeProposals.length < 2 || dialogState || rejectModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const inboxDialog = proposalListRef.current?.closest('[role="dialog"]');
      const targetDialog = event.target instanceof Element ? event.target.closest('[role="dialog"]') : null;
      if (targetDialog && targetDialog !== inboxDialog) return;
      if (Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).some((dialog) =>
        dialog !== inboxDialog && !dialog.closest("[inert]") && dialog.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      )) return;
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

  async function requestApproval(proposal: Proposal, options: {
    force?: boolean;
    selections?: ReturnType<typeof buildProposalSelections>;
    reason?: string;
  } = {}) {
    const result = await callOp<ApproveResult>("proposal.approve", { proposalId: proposal.id, ...options }, token);
    if (result.appliedCount > 0) {
      const nodeIds = proposal.changes.flatMap((change) => change.targetNodeId ? [change.targetNodeId] : []);
      if (proposal.targetNodeId) nodeIds.push(proposal.targetNodeId);
      invalidateDocuments(nodeIds.length > 0 ? nodeIds : undefined);
    }
    if (result.promoted) {
      const { agentId, spaceId, to } = result.promoted;
      setPromotions((previous) => ({
        token,
        levels: new Map(previous?.token === token ? previous.levels : undefined).set(trustScopeKey(agentId, spaceId), to),
      }));
    }
    return result;
  }

  async function executeBatch(action: "approve" | "reject", proposals: Proposal[]) {
    setActionLoading(true);
    setActionError(null);
    const succeeded = new Set<string>();
    const failed: string[] = [];
    try {
      for (const proposal of proposals) {
        try {
          if (action === "approve") await requestApproval(proposal);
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
      const res = await requestApproval(proposal, force ? { force: true } : undefined);
      setNotice(
        res.promoted
          ? `已批准。${proposal.authorName} 在${res.promoted.spaceId ? "该空间" : WORKSPACE_LABEL}累计获批 ${res.promoted.approvals} 次，信任等级已从 ${formatAgentTrustLevel(res.promoted.from)?.label ?? "未知"} 升为 ${formatAgentTrustLevel(res.promoted.to)?.label ?? "未知"}。`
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
      const res = await requestApproval(proposal, {
        selections,
        reason: partialNote.trim() || undefined,
        ...(force ? { force: true } : {}),
      });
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
          ? `已驳回该提案，并将驳回理由沉淀为本${SPACE_LABEL}协作准则（共 ${res.guidelineIds.length} 条）。`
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
    if (nodeIds.length === 0 || actionLoading) return;
    setActionLoading(true);
    setActionError(null);
    let updated = 0;
    let reviewDueAt = "";
    let error: string | undefined;
    let completed = false;
    try {
      // The review operation accepts at most 50 pages per request.
      for (let index = 0; index < nodeIds.length; index += 50) {
        const batch = nodeIds.slice(index, index + 50);
        const result = await callOp<{ updated: number; reviewDueAt: string }>(
          "inbox.reverifyStale", { nodeIds: batch, extendDays }, token,
        );
        updated += result.updated;
        reviewDueAt = result.reviewDueAt;
        completed = true;
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (completed) {
        setCheckedStaleIds(new Set());
        const due = new Date(reviewDueAt).toLocaleDateString("zh-CN");
        setNotice(updated ? `已确认 ${updated} 篇页面完成复盘，下次复盘限期为 ${due}。` : "所选页面已无需复盘。");
        onApplied?.();
        await loadAll();
      }
      if (error) setActionError(`复盘确认未完成。${error}`);
      setActionLoading(false);
    }
  }

  /* ── 异常执行动作 ── */
  async function retryFailedTask(task: FailedTaskInboxItem) {
    if (actionLoading || task.acknowledgedAt) return;
    setActionLoading(true);
    setActionError(null);
    try {
      const { sessionId } = await callOp<{ taskId: string; sessionId: string }>(
        "inbox.retryFailedSession", { sessionId: task.sessionId }, token,
      );
      invalidateOpCache(token, ["agent.listTasks"]);
      const acknowledgedAt = new Date().toISOString();
      setFailedTasks((items) => items.map((item) => item.sessionId === sessionId ? { ...item, acknowledgedAt } : item));
      setNotice(`已向 ${task.agentName} 派发复查，并归档原异常告警。可在人工派发任务队列中查看进度。`);
      await loadAll();
    } catch (error) {
      const code = error instanceof SynoApiError ? error.code : undefined;
      if (code === "conflict" || code === "not_found") await loadAll();
      setActionError(failedSessionRetryError(code));
    } finally {
      setActionLoading(false);
    }
  }

  async function undoFailedTask(task: FailedTaskInboxItem) {
    setActionLoading(true);
    setActionError(null);
    try {
      const res = await callOp<{ reverted: number; skipped: number }>(
        "session.undo",
        { sessionId: task.sessionId },
        token,
      );
      if (res.reverted > 0) invalidateDocuments();
      setNotice(
        `已回滚异常会话「${readableFailureText(task.title, task.failedOp)}」的 ${res.reverted} 处变更${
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
          ? "已确认归档该异常告警。"
          : `已将 ${res.updated} 条异常告警全部确认归档。`,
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
  const selectedProposalTargetNodeId = selectedProposal?.targetNodeId;

  const isFilteredBySpace = spaceFilter !== ALL_SPACES;
  // inbox.list and inbox.summary use the same counts query. proposal.list has no space or cursor parameter.
  const openWindow = proposalWindowCount(displayCounts.proposals, openProposals.length, OPEN_PROPOSAL_LIMIT, counts.proposals);
  const resolvedWindow = proposalWindowCount(filteredResolvedProposals.length, recentProposalCount, RECENT_PROPOSAL_LIMIT);
  const partialOpenCount = isFilteredBySpace && openWindow.truncated;
  const openCount = partialOpenCount ? openWindow.label : displayCounts.proposals;
  const emptyProposalMessage = proposalFilter === "open"
    ? isFilteredBySpace && openWindow.truncated
      ? `最近 ${OPEN_PROPOSAL_LIMIT} 份待审批提案中，${filterSpaceLabel}无记录。`
      : !isFilteredBySpace && counts.proposals > 0
        ? "待审批提案列表暂不可用。"
        : `${isFilteredBySpace ? filterSpaceLabel : ""}暂无待审批提案`
    : resolvedWindow.truncated
      ? `最近 ${RECENT_PROPOSAL_LIMIT} 份提案中，${isFilteredBySpace ? filterSpaceLabel : ""}无已处理记录。`
      : `${isFilteredBySpace ? filterSpaceLabel : ""}暂无已处理提案记录`;
  const loaded = !loading && !loadError;
  const showSpaceFilter = spaces.length > 0 || isFilteredBySpace;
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
          {loaded && displayCounts.total > 0 && (
            <Badge
              data-testid="inbox-header-badge"
              aria-label={`${partialOpenCount ? "至少 " : ""}${displayCounts.total} 条待处理`}
            >
              {displayCounts.total}{partialOpenCount && "+"}
            </Badge>
          )}
        </div>
        {loaded && (
          <div className={styles.categoryBar}>
            <Tabs aria-label="收件箱分类" value={category}
              options={inboxCategoryTabs(displayCounts, openCount).map(({ value, label, count }) => ({
                value,
                label: count === undefined ? label : <>{label} <Badge>{count}</Badge></>,
              }))}
              onChange={(next) => { if (next !== category) navigate(inboxViewRoute(next, spaceFilter), { replace: true }); }} />
          </div>
        )}
        <div className={styles.headerActions}>
          {showSpaceFilter && (
            <div className={styles.spaceFilter} data-testid="inbox-space-filter">
              <Select label={`按${SPACE_LABEL}筛选收件箱`} size="sm" value={spaceFilter}
                options={[
                  { value: ALL_SPACES, label: `全部${SPACE_LABEL}` },
                  ...orderedSpaceOptions.map(({ id, name }) => ({ value: id, label: name })),
                  ...(isFilteredBySpace && !activeFilterSpaceName ? [{ value: spaceFilter, label: filterSpaceLabel }] : []),
                ]}
                onChange={(id) => { if (typeof id === "string") setSpaceFilter(id); }} />
            </div>
          )}
          {loaded && category === "proposals" && (
            <Tabs aria-label="提案状态筛选" value={proposalFilter}
              options={[
                { value: "open", label: <>待处理 {openCount !== 0 && <Badge>{openCount}</Badge>}</> },
                { value: "resolved", label: <>已处理 {resolvedWindow.label !== 0 && <Badge>{resolvedWindow.label}</Badge>}</> },
              ]}
              onChange={(next) => {
                setProposalFilter(next);
                setSelectedProposalId(null);
                setMobilePane("list");
              }} />
          )}
          {loaded && category === "mentions" && (
            <>
              <Tabs aria-label="提及筛选" value={mentionFilter}
                options={[
                  { value: "unread", label: "未读", count: filteredUnreadMentionIds.length || undefined },
                  { value: "all", label: "全部", count: filteredMentions.length || undefined },
                ]}
                onChange={(next) => {
                  setMentionFilter(next);
                  setSelectedMentionId(null);
                  setMobilePane("list");
                }} />
              <Button
                type="button"
                variant="secondary" size="sm"
                disabled={actionLoading || filteredUnreadMentionIds.length === 0}
                onClick={() =>
                  void markMentionRead(
                    spaceFilter === ALL_SPACES ? undefined : filteredUnreadMentionIds,
                  )
                }
              >
                {isFilteredBySpace ? `当前${SPACE_LABEL}标为已读` : "全部标为已读"}
              </Button>
            </>
          )}
          {loaded && category === "failedTasks" && (
            <>
              <Tabs aria-label="异常执行筛选" value={failedFilter}
                options={[
                  { value: "unacked", label: "待处理", count: filteredUnackedSessionIds.length || undefined },
                  { value: "all", label: "全部", count: filteredFailedTasks.length || undefined },
                ]}
                onChange={(next) => {
                  setFailedFilter(next);
                  setSelectedSessionId(null);
                  setMobilePane("list");
                }} />
              <Button
                type="button"
                variant="secondary" size="sm"
                disabled={actionLoading || filteredUnackedSessionIds.length === 0}
                onClick={() =>
                  void ackFailedTasks(
                    spaceFilter === ALL_SPACES ? undefined : filteredUnackedSessionIds,
                  )
                }
              >
                {isFilteredBySpace ? `当前${SPACE_LABEL}全部归档` : "全部确认归档"}
              </Button>
              <AgentsTaskQueueLink />
            </>
          )}
          {loaded && category === "stale" && (
            <div className={styles.subActions}>
              <Button type="button" variant="secondary" size="sm"
                disabled={actionLoading || filteredStaleNodes.length === 0}
                onClick={() => setCheckedStaleIds(new Set(allStaleChecked ? [] : filteredStaleNodes.map((item) => item.nodeId)))}>
                {allStaleChecked ? "取消全选" : "全选本页"}
              </Button>
              <span className={styles.subSummary} role="status">
                已选 {visibleCheckedStaleIds.length} / {filteredStaleNodes.length} 篇
              </span>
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

      {memorySpaceFilter !== null && (
        <MemoryInboxSection
          hidden={category !== "memories"}
          token={token}
          spaces={spaces}
          activeSpaceId={activeSpaceId}
          initialMemoryState={initialMemoryState}
          spaceFilter={memorySpaceFilter}
          filteredSpaceLabel={isFilteredBySpace ? filterSpaceLabel : undefined}
          onResetSpaceFilter={() => setSpaceFilter(ALL_SPACES)}
          getNodePath={getNodePath}
          onNavigateNode={onNavigateNode}
          refreshVersion={memoryRefreshVersion + tagRefreshVersion}
          onMutated={onMemoryMutated}
        />
      )}

      {category === "proposals" && proposalFilter === "open" && selectedForBatch.length > 0 && (
        <div className={styles.subBar}>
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
              <span>{emptyProposalMessage}</span>
              {isFilteredBySpace &&
                (proposalFilter === "open" ? openProposals.length : resolvedProposals.length) > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSpaceFilter(ALL_SPACES)}
                  >
                    查看全部{SPACE_LABEL}（
                    {proposalFilter === "open" ? counts.proposals
                      : proposalWindowCount(resolvedProposals.length, recentProposalCount, RECENT_PROPOSAL_LIMIT).label}）
                  </Button>
                )}
            </div>
          </EmptyState>
        ) : (
          <div className={styles.layout} data-mobile-pane={isMobile ? mobilePane : undefined}>
            <div className={styles.listPane}>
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
                        {p.status === "open" && (
                          <Checkbox
                            className={styles.itemCheckbox}
                            aria-label={`选择提案 ${p.title}`}
                            checked={checkedProposalIds.has(p.id)}
                            disabled={actionLoading}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) => toggleProposalForBatch(p.id, event.target.checked)}
                            onTouchStart={(event) => event.stopPropagation()}
                          />
                        )}
                        <h3 className={styles.itemTitle}>
                          <button type="button" className={styles.itemButton} data-control-kind="card"
                            aria-current={p.id === selectedProposal?.id ? "true" : undefined}
                            title="↑ / K 上一条，↓ / J 下一条">{p.title}</button>
                        </h3>
                      </div>
                      <div className={styles.itemMeta}>
                        {p.status === "open" && p.stale && (
                          <Badge tone="warning" data-testid="inbox-item-stale">存在冲突</Badge>
                        )}
                        {p.reviews?.[0] && (
                          <Badge tone={p.reviews[0].verdict === "pass" ? "success" : p.reviews[0].verdict === "warn" ? "warning" : "danger"}
                            data-testid="inbox-item-critic">{CRITIC_VERDICT_LABEL[p.reviews[0].verdict]}</Badge>
                        )}
                        {p.status === "open" ? <RiskBadge {...p} /> : (
                          <StatusBadge status={p.status}>{STATUS_LABEL[p.status] ?? p.status}</StatusBadge>
                        )}
                      </div>
                      {p.rationale && <p className={styles.rationale}>{p.rationale}</p>}
                      <p className={styles.time}>
                        <span className={styles.spaceChip} data-testid="inbox-item-space">{spaceLabel}</span>
                        <span>{p.authorName} · {formatRelativeTimeZh(p.reviewedAt ?? p.createdAt)}</span>
                      </p>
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
              {!isMobile && activeProposals.length > 1 && (
                <p className={styles.shortcutHint}>↑ / K 上一条 · ↓ / J 下一条</p>
              )}
            </div>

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
                <div className={`${styles.reviewHeader} ${styles.proposalHeader}`}>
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
                    {selectedProposalTargetNodeId && !selectedProposal.changes.some((change) => change.targetNodeId) && (
                      <AppLink className={styles.textLink} to={{ kind: "shortPage", nodeId: selectedProposalTargetNodeId }}>
                        打开原文档 ↗
                      </AppLink>
                    )}
                  </div>
                </div>
                <dl className={styles.meta}>
                  {selectedProposal.status !== "open" && (
                    <MetaField label="处理结果">
                      <StatusBadge status={selectedProposal.status}>
                        {STATUS_LABEL[selectedProposal.status] ?? selectedProposal.status}
                      </StatusBadge>
                    </MetaField>
                  )}
                  <MetaField label={`所属${SPACE_LABEL}`} testId="inbox-detail-space">
                    {formatProposalSpaceLabel(selectedProposal, WORKSPACE_LABEL)}
                  </MetaField>
                  <MetaField label="风险等级"><RiskBadge {...selectedProposal} /></MetaField>
                  <MetaField label="提交人">
                    {selectedProposal.authorName}{" "}
                    {trustLabel && <Badge tone="agent">{trustLabel}</Badge>}
                  </MetaField>
                  <MetaField label="提交时间">{new Date(selectedProposal.createdAt).toLocaleString("zh-CN")}</MetaField>
                  {selectedProposal.reviewerName && (
                    <MetaField label="审批人">{selectedProposal.reviewerName}</MetaField>
                  )}
                  {selectedProposal.reviewedAt && (
                    <MetaField label="处理时间">{new Date(selectedProposal.reviewedAt).toLocaleString("zh-CN")}</MetaField>
                  )}
                  {selectedProposal.rationale && (
                    <MetaField label="理由" wide>{selectedProposal.rationale}</MetaField>
                  )}
                  {selectedProposal.rejectReason && (
                    <MetaField label={selectedProposal.status === "partial" ? "跳过说明" : "驳回理由"} wide>{selectedProposal.rejectReason}</MetaField>
                  )}
                </dl>
                {selectedProposal.riskReasons.length > 0 && (
                  <ul className={styles.riskReasons} aria-label="风险判定依据">
                    {selectedProposal.riskReasons.map((reason, idx) => (
                      <li key={idx} className={styles.riskReasonTag}>{reason}</li>
                    ))}
                  </ul>
                )}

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
                      token={token}
                      documents={documents}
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
                    ? `${filterSpaceLabel}暂无未读提及`
                    : `${filterSpaceLabel}暂无提及记录`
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
                    onClick={() => setSpaceFilter(ALL_SPACES)}
                  >
                    查看全部{SPACE_LABEL}（{mentionFilter === "unread" ? counts.mentions : mentions.length}）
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
                    <StatusBadge status={m.readAt ? "read" : "unread"}>
                      {m.readAt ? "已读" : "未读"}
                    </StatusBadge>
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
                <div className={styles.reviewHeader}>
                  <h3>{selectedMention.sourceTitle}</h3>
                  <div className={styles.reviewActions}>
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
                <dl className={styles.meta}>
                  <MetaField label="状态">
                    <StatusBadge status={selectedMention.readAt ? "read" : "unread"}
                    >
                      {selectedMention.readAt ? "已读" : "未读"}
                    </StatusBadge>
                  </MetaField>
                  <MetaField label="提及人">
                    {selectedMention.authorKind === "agent" && (
                      <span className={styles.agentMiniTag}>AI</span>
                    )}
                    {selectedMention.authorName}
                  </MetaField>
                  <MetaField label={`所属${SPACE_LABEL}`}>{selectedMention.spaceName}</MetaField>
                  <MetaField label="更新时间">{new Date(selectedMention.updatedAt).toLocaleString("zh-CN")}</MetaField>
                </dl>

                <div className={styles.quoteCard}>
                  <div className={styles.cardLabel}>提及所在段落摘录</div>
                  <p className={styles.quoteText}>
                    {selectedMention.snippet || "（该段落无纯文本内容）"}
                  </p>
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
                  ? `${filterSpaceLabel}暂无过期知识`
                  : "暂无过期知识。到达复盘限期或人工标记过期的页面会在此汇总提醒。"}
              </span>
              {isFilteredBySpace && staleNodes.length > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setSpaceFilter(ALL_SPACES)}
                >
                  查看全部{SPACE_LABEL}（{staleNodes.length}）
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
                    <Checkbox
                      className={styles.itemCheckbox}
                      disabled={actionLoading}
                      checked={checkedStaleIds.has(s.nodeId)}
                      onChange={() => toggleStaleCheck(s.nodeId)}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`选择「${s.title}」`}
                    />
                    <h3 className={styles.itemTitle}>
                      <button type="button" className={styles.itemButton} data-control-kind="card">{s.title}</button>
                    </h3>
                    <StatusBadge status="stale">
                      已过期
                    </StatusBadge>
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
                <div className={styles.reviewHeader}>
                  <h3>{selectedStale.title}</h3>
                  <div className={styles.reviewActions}>
                    <Button
                      type="button"
                      variant="primary" size="sm"
                      onClick={() => void reverifyNodes([selectedStale.nodeId])}
                      disabled={actionLoading}
                    >
                      确认已复盘并顺延 {extendDays} 天
                    </Button>
                    {onNavigateNode && (
                      <Button
                        type="button"
                        variant="secondary" size="sm"
                        onClick={() => onNavigateNode(selectedStale.nodeId)}
                        disabled={actionLoading}
                      >
                        打开页面编辑
                      </Button>
                    )}
                  </div>
                </div>
                <div className={styles.warnCard}>
                  <div className={styles.cardLabel}>过期提醒原因</div>
                  <p className={styles.cardText}>{selectedStale.reason}</p>
                </div>
                <section className={styles.previewCard} aria-label="页面正文预览">
                  <h4 className={styles.cardLabel}>页面正文预览</h4>
                  {stalePreview.loading ? <p className={styles.cardText} role="status">正在读取正文…</p>
                    : stalePreview.error ? <div className={styles.subActions}>
                      <p className={styles.cardText}>无法读取正文。页面可能已移动或当前账号无权访问。</p>
                      <Button type="button" size="sm" variant="secondary" onClick={stalePreview.retry}>重新读取</Button>
                    </div> : <p className={styles.previewText}>
                      {stalePreview.document?.text.trim() || "此页面暂无可预览的正文。"}
                    </p>}
                </section>


                <dl className={styles.meta}>
                  <MetaField label={`所属${SPACE_LABEL}`}>{selectedStale.spaceName}</MetaField>
                  <MetaField label="上次验证">
                    {selectedStale.verifiedByName
                      ? `${selectedStale.verifiedByName}${
                          selectedStale.verifiedAt
                            ? `（${new Date(selectedStale.verifiedAt).toLocaleDateString("zh-CN")}）`
                            : ""
                        }`
                      : "未记录"}
                  </MetaField>
                  <MetaField label="原复盘期">
                    {selectedStale.reviewDueAt
                      ? new Date(selectedStale.reviewDueAt).toLocaleDateString("zh-CN")
                      : "人工标记为过期"}
                  </MetaField>
                  <MetaField label="最近修改">
                    {selectedStale.updatedByName} ·{" "}
                    {new Date(selectedStale.updatedAt).toLocaleString("zh-CN")}
                  </MetaField>
                  <MetaField label="引用影响" wide>
                    {selectedStale.backlinkCount > 0
                      ? `当前被 ${selectedStale.backlinkCount} 篇文档引用，建议优先核对准确性`
                      : "暂无其他文档引用"}
                  </MetaField>
                </dl>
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
                    ? `${filterSpaceLabel}暂无待处理的异常告警`
                    : `${filterSpaceLabel}暂无异常执行记录`
                  : failedFilter === "unacked"
                    ? "没有待处理的异常告警。"
                    : "暂无异常执行记录"}
              </span>
              {isFilteredBySpace &&
                (failedFilter === "unacked" ? counts.failedTasks : failedTasks.length) > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSpaceFilter(ALL_SPACES)}
                  >
                    查看全部{SPACE_LABEL}（{failedFilter === "unacked" ? counts.failedTasks : failedTasks.length}）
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
                      <button type="button" className={styles.itemButton} data-control-kind="card">{readableFailureText(t.title, t.failedOp)}</button>
                    </h3>
                    <StatusBadge status={t.acknowledgedAt ? "acked" : "failed"}
                    >
                      {t.acknowledgedAt ? "已归档" : "失败告警"}
                    </StatusBadge>
                  </div>
                  <p className={styles.rationale}>{readableFailureText(t.errorMessage, t.failedOp)}</p>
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
                <div className={styles.reviewHeader}>
                  <h3>{readableFailureText(selectedTask.title, selectedTask.failedOp)}</h3>
                  <div className={styles.reviewActions}>
                    {!selectedTask.acknowledgedAt && (
                      <Button type="button" variant="primary" size="sm" onClick={() => void retryFailedTask(selectedTask)} disabled={actionLoading}>
                        重试 / 派发复查
                      </Button>
                    )}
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
                  </div>
                </div>
                <p className={styles.failureDescription}>Agent 自主会话异常执行告警</p>
                <div className={styles.errorCard}>
                  <div className={styles.cardLabel}>会话中止原因</div>
                  <p className={styles.cardText}>{failureSummary}</p>
                  {failedOpLabel && !failureSummary.includes(failedOpLabel) && (
                    <p className={styles.cardSubText}>出错操作　{failedOpLabel}</p>
                  )}
                  {(selectedTask.failedOp || failureSummary !== selectedTask.errorMessage) && (
                    <details className={styles.technicalDetails} key={selectedTask.sessionId}>
                      <summary>技术详情</summary>
                      {selectedTask.failedOp && <code>{selectedTask.failedOp}</code>}
                      {failureSummary !== selectedTask.errorMessage && (
                        <p className={styles.cardSubText}>{selectedTask.errorMessage}</p>
                      )}
                    </details>
                  )}
                </div>

                <dl className={styles.meta}>
                  <MetaField label="处理状态">
                    <StatusBadge status={selectedTask.acknowledgedAt ? "acked" : "failed"}
                    >
                      {selectedTask.acknowledgedAt ? "已确认归档" : "待处理"}
                    </StatusBadge>
                  </MetaField>
                  <MetaField label={`所属${SPACE_LABEL}`} testId="inbox-detail-space">
                    {selectedTask.spaceName ?? `${WORKSPACE_LABEL}（全局会话）`}
                  </MetaField>
                  <MetaField label="执行主体">
                    <span className={styles.agentMiniTag}>AI</span>
                    {selectedTask.agentName}（@{selectedTask.agentHandle}）
                    {trustLabel && <Badge tone="agent">{trustLabel}</Badge>}
                  </MetaField>
                  <MetaField label="涉及页面">
                    {selectedTask.targetNodeId && selectedTask.targetNodeTitle ? (
                      <AppLink className={styles.textLink} to={{ kind: "shortPage", nodeId: selectedTask.targetNodeId }}>
                        {selectedTask.targetNodeTitle} ↗
                      </AppLink>
                    ) : "未关联可打开的页面"}
                  </MetaField>
                  <MetaField label="失败时间">{new Date(selectedTask.failedAt).toLocaleString("zh-CN")}</MetaField>
                  {selectedTask.acknowledgedAt && (
                    <MetaField label="归档记录">
                      {selectedTask.acknowledgedByName ?? "人工确认"} ·{" "}
                      {new Date(selectedTask.acknowledgedAt).toLocaleString("zh-CN")}
                    </MetaField>
                  )}
                  <MetaField label="可逆写入" wide>
                    {selectedTask.reversibleChangeCount > 0
                      ? `该会话在失败前已写入 ${selectedTask.reversibleChangeCount} 处可逆变更，可一键完整撤回`
                      : "未产生已落库的可逆写操作"}
                  </MetaField>
                </dl>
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
            label={rejectSaveAsGuideline ? `驳回理由（将保存为${SPACE_LABEL}协作准则正文，必填）` : "驳回理由（可选）"}
            placeholder="说明需要修改的原因或团队约定…"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            maxLength={500}
          />
          <label className={styles.guidelineCheckRow}>
            <Checkbox
              checked={rejectSaveAsGuideline}
              data-testid="reject-save-guideline-checkbox"
              onChange={(e) => setRejectSaveAsGuideline(e.target.checked)}
            />
            <span>同时将驳回理由沉淀为本{SPACE_LABEL}协作准则</span>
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
                  请先填写上方驳回理由，再确认驳回并沉淀为本{SPACE_LABEL}协作准则。
                </span>
              )}
            </div>
          )}
        </div>
      </Modal>
    </section>
  );
}
