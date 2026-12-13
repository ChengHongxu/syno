import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckIcon } from "../components/icons.tsx";
import { callOp } from "../lib/api.ts";
import type { PresenceEntry } from "./EditorPane.tsx";
import styles from "./DocTrustBar.module.css";

const SpaceGuidelinesModal = lazy(() => import("./SpaceGuidelinesModal.tsx"));

interface Props {
  nodeId: string;
  spaceId?: string | null;
  token: string;
  readOnly?: boolean;
  embedded?: boolean;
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
  embedded = false,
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
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [guidelinesOpen, setGuidelinesOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useLayoutEffect(() => {
    setSlot(embedded ? null : document.getElementById("syno-topbar-trust-slot"));
  }, [embedded]);

  const positionPanel = useCallback(() => {
    const panel = panelRef.current;
    const anchor = triggerRef.current?.getBoundingClientRect();
    if (!panel || !anchor) return;
    const below = window.innerHeight - anchor.bottom;
    const above = anchor.top;
    const down = below >= above;
    panel.style.setProperty("--trust-edge", `${slot ? anchor.right : anchor.left}px`);
    panel.style.top = down ? `${anchor.bottom + 4}px` : "auto";
    panel.style.bottom = down ? "auto" : `${window.innerHeight - anchor.top + 4}px`;
    panel.style.maxHeight = `${Math.max(0, (down ? below : above) - 12)}px`;
  }, [slot]);

  useLayoutEffect(() => {
    if (!open) return;
    positionPanel();
    panelRef.current?.focus({ preventScroll: true });
  }, [open, positionPanel]);

  useEffect(() => {
    if (!open) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      panelRef.current?.hidePopover();
      triggerRef.current?.focus();
    };
    window.addEventListener("keydown", onEscape, true);
    window.addEventListener("resize", positionPanel);
    window.addEventListener("scroll", positionPanel, true);
    return () => {
      window.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("resize", positionPanel);
      window.removeEventListener("scroll", positionPanel, true);
    };
  }, [open, positionPanel]);

  const dueDays = formatDueDays(reviewDueAt);
  const reviewLabel = reviewState === "verified" ? "已验证"
    : reviewState === "stale" ? "已过期"
    : reviewState === "reviewed" ? "已复核"
    : epistemicTier === "agent_unreviewed" ? "Agent 草稿" : "草稿状态";
  const [tone, summary] = docAgents.length > 0 ? ["agent", `${docAgents.length} 个 Agent 协作中`]
    : pendingAgentBlocks > 0 ? ["pending", `${pendingAgentBlocks} 块待复核`]
    : openProposalCount > 0 ? ["pending", `${openProposalCount} 份待审提案`]
    : [epistemicTier === "agent_unreviewed" && reviewState === "draft" ? "agent" : reviewState, reviewLabel];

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
      panelRef.current?.focus({ preventScroll: true });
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
      panelRef.current?.focus({ preventScroll: true });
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

  const bar = (
    <div className={styles.bar} data-inline={slot ? undefined : "true"} data-testid="doc-trust-bar">
      <button
        ref={triggerRef}
        type="button"
        className={styles.chip}
        data-tone={tone}
        popoverTarget={panelId}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="doc-trust-trigger"
      >
        {tone === "verified" ? <CheckIcon width={12} height={12} /> : <span className={styles.dot} aria-hidden />}
        <span>{summary}</span>
      </button>

      <div
        id={panelId}
        ref={panelRef}
        className={styles.panel}
        data-align={slot ? "end" : undefined}
        popover="auto"
        role="dialog"
        aria-label="文档信任与协作"
        tabIndex={-1}
        onBeforeToggle={(event) => {
          if (event.newState === "open") positionPanel();
        }}
        onToggle={(event) => setOpen(event.newState === "open")}
        data-testid="doc-trust-popover"
      >
        <section className={styles.section} aria-label="知识审阅">
          <div className={styles.row}>
            <strong>{reviewLabel}</strong>
            {!readOnly && (reviewState === "stale" || reviewState === "draft" || reviewState === "reviewed") && (
              <button
                type="button"
                className={styles.action}
                disabled={busyKey !== null}
                data-testid="doc-trust-verify-btn"
                onClick={() => void handleSetVerified()}
              >
                {busyKey === "verify" ? "提交中…" : reviewState === "stale" ? "重新验证" : "标记已验证"}
              </button>
            )}
          </div>
          {dueDays !== null && (
            <span>{dueDays > 0 ? `距复盘 ${dueDays} 天` : dueDays === 0 ? "今天应复盘" : `复盘已逾期 ${-dueDays} 天`}</span>
          )}
          {staleReason && (
            <div className={styles.row} data-testid="doc-trust-stale-reason">
              <span>{staleReason}</span>
              {taintedByNodeId && onOpenNode && (
                <button
                  type="button"
                  className={styles.action}
                  data-testid="doc-trust-open-taint-source"
                  onClick={() => onOpenNode(taintedByNodeId)}
                >
                  查看上游文档
                </button>
              )}
            </div>
          )}
          {pendingAgentBlocks > 0 && (
            <div className={styles.row}>
              <span>{pendingAgentBlocks} 块待复核</span>
              {!readOnly && (
                <button
                  type="button"
                  className={styles.action}
                  data-testid="doc-trust-mark-all-reviewed"
                  onClick={onMarkAllBlocksReviewed}
                >
                  全部标记已复核（{pendingAgentBlocks} 块）
                </button>
              )}
            </div>
          )}
          {evidenceBlockCount > 0 && <span>证据覆盖 {evidenceBlockCount}/{Math.max(1, totalBlocks)} 块</span>}
        </section>

        {openProposalCount > 0 && (
          <section className={styles.section} aria-label="提案" data-testid="doc-trust-proposals">
            <div className={styles.row}>
              <strong>{openProposalCount} 份待审提案</strong>
              {onOpenInbox && (
                <button type="button" className={styles.action} onClick={() => {
                  panelRef.current?.hidePopover();
                  onOpenInbox();
                }}>去收件箱审阅</button>
              )}
            </div>
            {inlineProposalCount > 0 && (
              <div className={styles.row}>
                <span>{inlineProposalCount} 条行内建议</span>
                <button
                  type="button"
                  className={styles.action}
                  onClick={onToggleInlineSuggestions}
                >
                  {showInlineSuggestions ? "隐藏行内建议" : "显示行内建议"}
                </button>
              </div>
            )}
          </section>
        )}

        {docAgents.length > 0 && (
          <section className={styles.section} aria-label="正在协作的 Agent">
            <strong>正在协作的 Agent</strong>
            {docAgents.map((agent) => {
              const summary = agent.summary || (agent.activity === "editing" ? "正在写入文档" : "正在查看文档");
              return (
                <details key={agent.principalId} className={styles.agent}>
                  <summary data-testid={`doc-agent-pill-${agent.principalId}`}>
                    <b>{agent.displayName}</b> · {summary}
                  </summary>
                  {!!agent.steps?.length && (
                    <ul className={styles.steps} aria-label="最近动作">
                      {agent.steps.slice().reverse().map((step, idx) => (
                        <li key={`${step.at}-${idx}`} className={styles.row}>
                          <span title={step.op}>{step.summary}</span>
                          <time dateTime={step.at}>{formatTimeShort(step.at)}</time>
                        </li>
                      ))}
                    </ul>
                  )}
                  {!readOnly && (
                    <div className={styles.agentActions}>
                      {agent.sessionId && (
                        <button
                          type="button"
                          className={styles.action}
                          data-danger="true"
                          disabled={busyKey !== null}
                          data-testid="interrupt-agent-session"
                          onClick={() => void handleInterruptSession(agent)}
                        >
                          {busyKey === `fail:${agent.principalId}` ? "中断中…" : "中断会话"}
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.action}
                        data-danger="true"
                        disabled={busyKey !== null}
                        data-testid="suspend-agent-btn"
                        onClick={() => void handleSuspendAgent(agent)}
                      >
                        {busyKey === `suspend:${agent.principalId}` ? "暂停中…" : "暂停 Agent"}
                      </button>
                    </div>
                  )}
                </details>
              );
            })}
          </section>
        )}

        {actionErr && <p className={styles.error} role="alert">{actionErr}</p>}
        {spaceId && (
          <div className={styles.section}>
            <button
              type="button"
              className={styles.action}
              data-testid="doc-trust-guidelines-btn"
              onClick={() => {
                panelRef.current?.hidePopover();
                setGuidelinesOpen(true);
              }}
            >
              空间协作准则
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {slot ? createPortal(bar, slot) : bar}
      {guidelinesOpen && spaceId && (
        <Suspense fallback={null}>
          <SpaceGuidelinesModal
            open
            token={token}
            spaceId={spaceId}
            readOnly={readOnly}
            onClose={() => {
              setGuidelinesOpen(false);
              triggerRef.current?.focus();
            }}
          />
        </Suspense>
      )}
    </>
  );
}
