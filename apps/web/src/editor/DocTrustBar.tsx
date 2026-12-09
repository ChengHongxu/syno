import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { callOp } from "../lib/api.ts";
import type { PresenceEntry } from "./EditorPane.tsx";
import styles from "./DocTrustBar.module.css";

const SpaceGuidelinesModal = lazy(() => import("./SpaceGuidelinesModal.tsx"));

interface Props {
  nodeId: string;
  spaceId?: string | null;
  token: string;
  readOnly?: boolean;
  reviewState?: string;
  epistemicTier?: string;
  staleReason?: string | null;
  taintedByNodeId?: string | null;
  reviewDueAt?: string | null;
  docAgents: PresenceEntry[];
  pendingAgentBlocks: number;
  evidenceBlockCount: number;
  totalBlocks: number;
  openProposalCount: number;
  inlineProposalCount: number;
  showInlineSuggestions: boolean;
  onToggleInlineSuggestions: () => void;
  onOpenInbox?: () => void;
  onOpenNode?: (nodeId: string) => void;
  onMarkAllBlocksReviewed: () => void;
  onReviewStateUpdated: (next: {
    reviewState: string;
    reviewDueAt: string | null;
    verifiedAt: string | null;
    staleReason?: string | null;
    taintedByNodeId?: string | null;
    epistemicTier?: string;
  }) => void;
  onAgentInterrupted: (principalId: string) => void;
  onInboxChanged?: () => void;
}

function formatDueDays(dueIso?: string | null): number | null {
  if (!dueIso) return null;
  const ts = Date.parse(dueIso);
  if (!Number.isFinite(ts)) return null;
  return Math.ceil((ts - Date.now()) / (24 * 3600 * 1000));
}

function formatTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function DocTrustBar({
  nodeId,
  spaceId,
  token,
  readOnly = false,
  reviewState = "draft",
  epistemicTier,
  staleReason,
  taintedByNodeId,
  reviewDueAt,
  docAgents,
  pendingAgentBlocks,
  evidenceBlockCount,
  totalBlocks,
  openProposalCount,
  inlineProposalCount,
  showInlineSuggestions,
  onToggleInlineSuggestions,
  onOpenInbox,
  onOpenNode,
  onMarkAllBlocksReviewed,
  onReviewStateUpdated,
  onAgentInterrupted,
  onInboxChanged,
}: Props) {
  const [openAgentId, setOpenAgentId] = useState<string | null>(null);
  const [guidelinesOpen, setGuidelinesOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setOpenAgentId(null);
    setGuidelinesOpen(false);
    setActionErr(null);
  }, [nodeId]);

  useEffect(() => {
    if (!openAgentId) return;
    const onPointerDown = (e: PointerEvent) => {
      if (barRef.current && e.target instanceof Node && !barRef.current.contains(e.target)) {
        setOpenAgentId(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [openAgentId]);

  const dueDays = formatDueDays(reviewDueAt);

  const handleInterruptSession = async (agent: PresenceEntry) => {
    if (!agent.sessionId || busyKey) return;
    setBusyKey(`fail:${agent.principalId}`);
    setActionErr(null);
    try {
      await callOp(
        "session.fail",
        {
          sessionId: agent.sessionId,
          errorMessage: "由人类审阅者在文档内手动中断任务",
          failedOp: agent.op,
          nodeId,
        },
        token,
      );
      onAgentInterrupted(agent.principalId);
      onInboxChanged?.();
      setOpenAgentId(null);
    } catch (e) {
      setActionErr(e instanceof Error ? e.message : "中断任务失败");
    } finally {
      setBusyKey(null);
    }
  };

  const handleSuspendAgent = async (agent: PresenceEntry) => {
    if (busyKey) return;
    setBusyKey(`suspend:${agent.principalId}`);
    setActionErr(null);
    try {
      await callOp(
        "agent.update",
        { agentId: agent.principalId, status: "suspended" },
        token,
      );
      onAgentInterrupted(agent.principalId);
      setOpenAgentId(null);
    } catch (e) {
      setActionErr(e instanceof Error ? e.message : "暂停 Agent 失败（需所有者权限）");
    } finally {
      setBusyKey(null);
    }
  };

  const handleSetVerified = async () => {
    if (readOnly || busyKey) return;
    setBusyKey("verify");
    setActionErr(null);
    try {
      const res = await callOp<{
        node: {
          reviewState: string;
          reviewDueAt?: string | null;
          verifiedAt?: string | null;
          staleReason?: string | null;
          taintedByNodeId?: string | null;
          epistemicTier?: string;
        };
      }>("node.setReviewState", { nodeId, reviewState: "verified" }, token);
      onReviewStateUpdated({
        reviewState: res.node.reviewState,
        reviewDueAt: res.node.reviewDueAt ?? null,
        verifiedAt: res.node.verifiedAt ?? null,
        staleReason: res.node.staleReason ?? null,
        taintedByNodeId: res.node.taintedByNodeId ?? null,
        epistemicTier: res.node.epistemicTier ?? "verified",
      });
      onInboxChanged?.();
    } catch (e) {
      setActionErr(e instanceof Error ? e.message : "标记已验证失败");
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div ref={barRef} className={styles.bar} data-testid="doc-trust-bar">
      {docAgents.map((agent) => {
        const isOpen = openAgentId === agent.principalId;
        const summary =
          agent.summary || (agent.activity === "editing" ? "正在写入文档" : "正在查看文档");
        const steps = agent.steps ?? [];
        return (
          <div key={agent.principalId} className={styles.pillWrap}>
            <button
              type="button"
              className={styles.agentPill}
              data-testid={`doc-agent-pill-${agent.principalId}`}
              aria-expanded={isOpen}
              onClick={() => {
                setActionErr(null);
                setOpenAgentId((cur) => (cur === agent.principalId ? null : agent.principalId));
              }}
            >
              <span className={styles.agentDot} aria-hidden />
              <span>
                {agent.displayName}：{summary}
              </span>
            </button>
            {isOpen && (
              <div className={styles.dropdown} role="dialog" aria-label={`${agent.displayName} 实时动态`}>
                <div className={styles.dropHead}>
                  <span>{agent.displayName} · 最近动作</span>
                  <button
                    type="button"
                    className={styles.inlineBtn}
                    onClick={() => setOpenAgentId(null)}
                  >
                    收起
                  </button>
                </div>
                {steps.length > 0 ? (
                  <ul className={styles.stepList}>
                    {[...steps].reverse().map((st, idx) => (
                      <li key={`${st.at}-${idx}`} className={styles.stepItem}>
                        <span className={styles.stepText} title={`${st.summary} (${st.op})`}>
                          {st.summary}
                        </span>
                        <span className={styles.stepTime}>{formatTimeShort(st.at)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className={styles.stepText}>{summary}</span>
                )}
                {!readOnly && (
                  <div className={styles.dropActions}>
                    {agent.sessionId && (
                      <button
                        type="button"
                        className={styles.dangerBtn}
                        disabled={busyKey !== null}
                        data-testid="interrupt-agent-session"
                        onClick={() => void handleInterruptSession(agent)}
                      >
                        {busyKey === `fail:${agent.principalId}` ? "中断中…" : "中断会话"}
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.dangerBtn}
                      disabled={busyKey !== null}
                      data-testid="suspend-agent-btn"
                      onClick={() => void handleSuspendAgent(agent)}
                    >
                      {busyKey === `suspend:${agent.principalId}` ? "暂停中…" : "暂停 Agent"}
                    </button>
                  </div>
                )}
                {actionErr && <span className={styles.errMsg}>{actionErr}</span>}
              </div>
            )}
          </div>
        );
      })}

      <span
        className={styles.statusPill}
        data-state={reviewState}
        data-tier={epistemicTier}
        title={staleReason || undefined}
      >
        <span className={styles.statusDot} aria-hidden />
        <span>
          {reviewState === "verified"
            ? dueDays !== null && dueDays > 0
              ? `已验证 · 距复盘 ${dueDays} 天`
              : "已验证"
            : reviewState === "stale"
              ? "已过期待复盘"
              : reviewState === "reviewed"
                ? "已复核"
                : epistemicTier === "agent_unreviewed"
                  ? "Agent 草稿"
                  : "草稿状态"}
        </span>
        {!readOnly && (reviewState === "stale" || reviewState === "draft" || reviewState === "reviewed") && (
          <button
            type="button"
            className={styles.inlineBtn}
            disabled={busyKey !== null}
            data-testid="doc-trust-verify-btn"
            onClick={() => void handleSetVerified()}
          >
            {busyKey === "verify" ? "提交中…" : reviewState === "stale" ? "重新验证" : "标记已验证"}
          </button>
        )}
      </span>

      {staleReason && (
        <span
          className={styles.staleNoticePill}
          data-testid="doc-trust-stale-reason"
          title={staleReason}
        >
          <span className={styles.staleNoticeText}>{staleReason}</span>
          {taintedByNodeId && onOpenNode && (
            <button
              type="button"
              className={styles.inlineBtn}
              data-testid="doc-trust-open-taint-source"
              onClick={() => onOpenNode(taintedByNodeId)}
            >
              查看上游文档
            </button>
          )}
        </span>
      )}

      {pendingAgentBlocks > 0 && (
        <span className={styles.statusPill}>
          <span>{pendingAgentBlocks} 块待复核</span>
          {!readOnly && (
            <button
              type="button"
              className={styles.inlineBtn}
              data-testid="doc-trust-mark-all-reviewed"
              onClick={onMarkAllBlocksReviewed}
            >
              全部已复核
            </button>
          )}
        </span>
      )}

      {evidenceBlockCount > 0 && (
        <span className={styles.statusPill}>
          证据覆盖 {evidenceBlockCount}/{Math.max(1, totalBlocks)} 块
        </span>
      )}

      {openProposalCount > 0 && (
        <span className={styles.proposalPill} data-testid="doc-trust-proposals">
          {inlineProposalCount > 0 ? (
            <>
              <span>
                {inlineProposalCount} 条行内建议
                {openProposalCount > inlineProposalCount
                  ? `（共 ${openProposalCount} 条待审）`
                  : ""}
              </span>
              <button
                type="button"
                className={styles.inlineBtn}
                onClick={onToggleInlineSuggestions}
              >
                {showInlineSuggestions ? "隐藏" : "显示"}
              </button>
            </>
          ) : (
            <span>{openProposalCount} 条待审提案</span>
          )}
          {onOpenInbox && (
            <button
              type="button"
              className={styles.inlineBtn}
              onClick={onOpenInbox}
            >
              {inlineProposalCount > 0 ? "收件箱" : "去收件箱审阅"}
            </button>
          )}
        </span>
      )}

      {spaceId && (
        <button
          type="button"
          className={styles.guidelinesBtn}
          data-testid="doc-trust-guidelines-btn"
          onClick={() => setGuidelinesOpen(true)}
        >
          空间协作准则
        </button>
      )}

      {guidelinesOpen && spaceId && (
        <Suspense fallback={null}>
          <SpaceGuidelinesModal
            open={guidelinesOpen}
            token={token}
            spaceId={spaceId}
            readOnly={readOnly}
            onClose={() => setGuidelinesOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
