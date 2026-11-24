import { EmptyState, Button, Drawer, IconButton, Tag } from "@syno/ui";
import { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./ProposalInbox.module.css";
import ProposalDiff, {
  ProposalResolutionView,
  buildProposalSelections,
  collectSelectableUnits,
  type ChangeDescription,
  type ProposalResolution,
} from "./ProposalDiff.tsx";
import { XIcon } from "../components/icons.tsx";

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
  changes: ChangeDescription[];
}

interface InboxCounts {
  proposals: number;
  mentions: number;
  stale: number;
  failedTasks: number;
  total: number;
}

interface MentionInboxItem {
  id: string;
  sourceNodeId: string;
  sourceTitle: string;
  sourceType: string;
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
  reversibleChangeCount: number;
  startedAt: string;
  failedAt: string;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
}

export interface ProposalInboxProps {
  token: string;
  leftOffset?: number;
  initialTab?: CategoryTab;
  initialTabVersion?: number;
  onClose: () => void;
  onApplied?: () => void;
  onNavigateNode?: (nodeId: string) => void;
  onCountsChange?: (total: number) => void;
}

export type CategoryTab = "proposals" | "mentions" | "stale" | "failedTasks";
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

const EMPTY_COUNTS: InboxCounts = {
  proposals: 0,
  mentions: 0,
  stale: 0,
  failedTasks: 0,
  total: 0,
};

export default function ProposalInbox({
  token,
  leftOffset = 270,
  initialTab,
  initialTabVersion,
  onClose,
  onApplied,
  onNavigateNode,
  onCountsChange,
}: ProposalInboxProps) {
  const headerRef = useRef<HTMLElement>(null);
  const initialTabRef = useRef<CategoryTab | undefined>(initialTab);
  initialTabRef.current = initialTab;
  const [category, setCategory] = useState<CategoryTab>(initialTab ?? "proposals");

  useEffect(() => {
    if (initialTab) {
      setCategory(initialTab);
    }
  }, [initialTab, initialTabVersion]);

  useLayoutEffect(() => {
    const dialog = headerRef.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    dialog.style.setProperty("--inbox-left", `${Math.max(0, leftOffset)}px`);
    return () => {
      dialog.style.removeProperty("--inbox-left");
    };
  }, [leftOffset]);

  // 四类汇总与三类非提案数据（由 inbox.list 返回）
  const [counts, setCounts] = useState<InboxCounts>(EMPTY_COUNTS);
  const [mentions, setMentions] = useState<MentionInboxItem[]>([]);
  const [staleNodes, setStaleNodes] = useState<StaleNodeInboxItem[]>([]);
  const [failedTasks, setFailedTasks] = useState<FailedTaskInboxItem[]>([]);

  // 提案分栏状态
  const [proposalFilter, setProposalFilter] = useState<ProposalFilter>("open");
  const [openProposals, setOpenProposals] = useState<Proposal[]>([]);
  const [resolvedProposals, setResolvedProposals] = useState<Proposal[]>([]);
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

  const loadAll = useCallback(async (isInitial = false) => {
    if (isInitial) setLoading(true);
    setLoadError(null);
    try {
      const [inboxData, openData, recentData] = await Promise.all([
        callOp<{
          counts: InboxCounts;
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

      setCounts(inboxData.counts);
      onCountsChange?.(inboxData.counts.total);
      setMentions(inboxData.mentions);
      setStaleNodes(inboxData.staleNodes);
      setFailedTasks(inboxData.failedTasks);
      setOpenProposals(openData.proposals);
      setResolvedProposals(recentData.proposals.filter((p) => p.status !== "open"));

      // 首次打开收件箱时，若未显式指定分栏，则优先切到首个非空待办分栏；
      // 若调用方显式指定了 initialTab（例如首页「过期知识提醒」直达 stale），始终停留在目标分栏。
      if (isInitial && !initialTabRef.current) {
        if (inboxData.counts.proposals > 0) setCategory("proposals");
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
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      if (isInitial) setLoading(false);
    }
  }, [token, onCountsChange]);

  useEffect(() => {
    void loadAll(true);
  }, [loadAll]);

  /* ── 提案分栏派生状态 ── */
  const activeProposals = proposalFilter === "open" ? openProposals : resolvedProposals;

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
    setActionError(null);
  }, [selectedProposal?.id, selectedProposal?.status]);

  /* ── 提及分栏派生状态 ── */
  const visibleMentions = useMemo(
    () => (mentionFilter === "unread" ? mentions.filter((m) => !m.readAt) : mentions),
    [mentions, mentionFilter],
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
    if (staleNodes.length === 0) return null;
    if (selectedStaleNodeId) {
      const match = staleNodes.find((s) => s.nodeId === selectedStaleNodeId);
      if (match) return match;
    }
    return staleNodes[0] ?? null;
  }, [staleNodes, selectedStaleNodeId]);

  /* ── 失败任务分栏派生状态 ── */
  const visibleFailedTasks = useMemo(
    () => (failedFilter === "unacked" ? failedTasks.filter((t) => !t.acknowledgedAt) : failedTasks),
    [failedTasks, failedFilter],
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

  async function approveFull(proposal: Proposal) {
    if (!window.confirm("确认批准此提案？")) return;
    setActionLoading(true);
    setActionError(null);
    try {
      const res = await callOp<{
        status: string;
        appliedCount: number;
        promoted: { from: number; to: number; approvals: number } | null;
      }>("proposal.approve", { proposalId: proposal.id }, token);
      setNotice(
        res.promoted
          ? `已批准。${proposal.authorName} 累计获批 ${res.promoted.approvals} 次，信任等级自动从 L${res.promoted.from} 升到 L${res.promoted.to}，此后 L2 操作免审批（可在 Agent 页一键降级）。`
          : `已批准提案「${proposal.title}」，共执行 ${res.appliedCount} 项变更。`,
      );
      onApplied?.();
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  async function approvePartial(proposal: Proposal) {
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
        },
        token,
      );
      const acceptedN = res.resolution?.acceptedCount ?? selectedUnits.size;
      const skippedN = res.resolution?.skippedCount ?? allUnitIds.length - selectedUnits.size;
      setNotice(
        `已部分接受「${proposal.title}」：执行 ${acceptedN} 项，跳过 ${skippedN} 项，结果已回传给 ${proposal.authorName}。`,
      );
      onApplied?.();
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  async function rejectProposal(proposalId: string) {
    const reason = window.prompt("驳回理由（可选，会回传给 Agent 供其修改后重提）：");
    if (reason === null) return;
    setActionLoading(true);
    setActionError(null);
    try {
      await callOp("proposal.reject", { proposalId, reason: reason || undefined }, token);
      setNotice("已驳回该提案，理由已回传给提交者。");
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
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
      await callOp("inbox.markMentionRead", { mentionIds: [m.id] }, token).catch(() => {});
    }
    onNavigateNode?.(m.sourceNodeId);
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
  const allStaleChecked = staleNodes.length > 0 && checkedStaleIds.size === staleNodes.length;
  const selectedProposalTargetNodeId =
    selectedProposal?.targetNodeId ??
    selectedProposal?.changes.find((c) => c.targetNodeId)?.targetNodeId;

  return (
    <Drawer open onClose={onClose} transparent showCloseButton={false} className={styles.container} aria-label="收件箱">
      <header ref={headerRef} className={styles.header}>
        <div className={styles.headerLeft}>
          <h2>收件箱</h2>
          {!loading && !loadError && (
            <>
              <span className={styles.badge} data-empty={counts.total === 0 || undefined}>
                {counts.total}
              </span>
              <span className={styles.headerHint}>待办工作流中心</span>
            </>
          )}
        </div>
        <IconButton size="sm" className={styles.closeBtn} onClick={onClose} aria-label="关闭" type="button">
          <XIcon />
        </IconButton>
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

      {/* 四类分栏标签栏 */}
      <div className={styles.categoryBar} role="tablist" aria-label="收件箱分类">
        {(
          [
            { id: "proposals", label: "待批提案", count: counts.proposals },
            { id: "mentions", label: "提及", count: counts.mentions },
            { id: "stale", label: "过期知识", count: counts.stale },
            { id: "failedTasks", label: "失败任务", count: counts.failedTasks },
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
            }}
          >
            <span>{tab.label}</span>
            <span className={styles.categoryCount} data-nonzero={tab.count > 0 || undefined}>
              {tab.count}
            </span>
          </Button>
        ))}
      </div>

      {/* 各分栏上下文筛选与批量操作工具条 */}
      {category === "proposals" && (
        <div className={styles.subBar}>
          <span className={styles.subSummary}>
            待审批 {openProposals.length} 份 · 已处理 {resolvedProposals.length} 份
          </span>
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
              }}
            >
              已处理
            </Button>
          </div>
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
              未读 ({counts.mentions})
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
              全部 ({mentions.length})
            </Button>
          </div>
          <Button
            type="button"
            variant="secondary" size="sm"
            disabled={actionLoading || counts.mentions === 0}
            onClick={() => void markMentionRead(undefined)}
          >
            全部标为已读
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
              disabled={staleNodes.length === 0}
              onChange={(e) => {
                if (e.target.checked) {
                  setCheckedStaleIds(new Set(staleNodes.map((s) => s.nodeId)));
                } else {
                  setCheckedStaleIds(new Set());
                }
              }}
            />
            <span>
              已选 {checkedStaleIds.size} / {staleNodes.length} 篇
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
              disabled={actionLoading || checkedStaleIds.size === 0}
              onClick={() => void reverifyNodes([...checkedStaleIds])}
            >
              批量复盘确认 ({checkedStaleIds.size})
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
              待处理 ({counts.failedTasks})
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
              全部 ({failedTasks.length})
            </Button>
          </div>
          <Button
            type="button"
            variant="secondary" size="sm"
            disabled={actionLoading || counts.failedTasks === 0}
            onClick={() => void ackFailedTasks(undefined)}
          >
            全部确认归档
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
            {proposalFilter === "open" ? "暂无待审批提案" : "暂无已处理提案记录"}
          </EmptyState>
        ) : (
          <div className={styles.layout}>
            <ul className={styles.list}>
              {activeProposals.map((p) => (
                <li
                  key={p.id}
                  className={styles.item}
                  data-selected={selectedProposal?.id === p.id || undefined}
                  onClick={() => setSelectedProposalId(p.id)}
                >
                  <div className={styles.itemHeader}>
                    <h3 className={styles.itemTitle}>
                      <button type="button" className={styles.itemButton} data-control-kind="card">{p.title}</button>
                    </h3>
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
                  <p className={styles.time}>
                    {p.authorName} · {relativeTime(p.reviewedAt ?? p.createdAt)}
                  </p>
                </li>
              ))}
            </ul>

            {selectedProposal && (
              <div className={styles.detail}>
                <div className={styles.detailHeader}>
                  <h3>{selectedProposal.title}</h3>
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
                    <ProposalDiff
                      changes={selectedProposal.changes}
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

                    <div className={styles.actions}>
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
                      <Button
                        type="button"
                        variant="danger" size="sm"
                        className={styles.rejectBtn}
                        onClick={() => void rejectProposal(selectedProposal.id)}
                        disabled={actionLoading}
                      >
                        拒绝
                      </Button>
                    </div>
                  </>
                ) : selectedProposal.resolution ? (
                  <ProposalResolutionView resolution={selectedProposal.resolution} />
                ) : null}
              </div>
            )}
          </div>
        ))}

      {/* ────────────── 2. 提及 ────────────── */}
      {category === "mentions" &&
        (visibleMentions.length === 0 ? (
          <EmptyState>
            {mentionFilter === "unread"
              ? "没有未读提及。队友或 Agent 在文档中 @你 时会出现在这里。"
              : "暂无提及记录"}
          </EmptyState>
        ) : (
          <div className={styles.layout}>
            <ul className={styles.list}>
              {visibleMentions.map((m) => (
                <li
                  key={m.id}
                  className={styles.item}
                  data-selected={selectedMention?.id === m.id || undefined}
                  onClick={() => setSelectedMentionId(m.id)}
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
                    {m.authorKind === "agent" && <span className={styles.agentMiniTag}>AI</span>}
                    {m.authorName} · {m.spaceName} · {relativeTime(m.updatedAt)}
                  </p>
                </li>
              ))}
            </ul>

            {selectedMention && (
              <div className={styles.detail}>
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
        (staleNodes.length === 0 ? (
          <EmptyState>
            暂无过期知识。到达复盘限期或人工标记过期的页面会在此汇总提醒。
          </EmptyState>
        ) : (
          <div className={styles.layout}>
            <ul className={styles.list}>
              {staleNodes.map((s) => (
                <li
                  key={s.nodeId}
                  className={styles.item}
                  data-selected={selectedStale?.nodeId === s.nodeId || undefined}
                  onClick={() => setSelectedStaleNodeId(s.nodeId)}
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
                    {s.spaceName}
                    {s.backlinkCount > 0 ? ` · 被引用 ${s.backlinkCount} 处` : ""} ·{" "}
                    {relativeTime(s.updatedAt)}
                  </p>
                </li>
              ))}
            </ul>

            {selectedStale && (
              <div className={styles.detail}>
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
            {failedFilter === "unacked"
              ? "没有待处理的失败任务。Agent 会话异常中断时会在此汇总告警。"
              : "暂无失败任务记录"}
          </EmptyState>
        ) : (
          <div className={styles.layout}>
            <ul className={styles.list}>
              {visibleFailedTasks.map((t) => (
                <li
                  key={t.sessionId}
                  className={styles.item}
                  data-selected={selectedTask?.sessionId === t.sessionId || undefined}
                  onClick={() => setSelectedSessionId(t.sessionId)}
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
                    <span className={styles.agentMiniTag}>AI</span>
                    {t.agentName}
                    {t.reversibleChangeCount > 0 && !t.acknowledgedAt
                      ? ` · 含 ${t.reversibleChangeCount} 处可撤变更`
                      : ""}{" "}
                    · {relativeTime(t.failedAt)}
                  </p>
                </li>
              ))}
            </ul>

            {selectedTask && (
              <div className={styles.detail}>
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
    </Drawer>
  );
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}
