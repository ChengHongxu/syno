import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { callOp } from "../lib/api.ts";
import styles from "./InlineSuggestionsLayer.module.css";

export interface DocInlineSuggestionItem {
  itemKey?: string;
  op: "insert" | "update" | "delete" | "move";
  blockId?: string;
  afterBlockId?: string | null;
  beforeText?: string;
  afterText?: string;
  blockType?: string;
  provenance?: {
    source?: string;
    tool?: string;
    rationale?: string;
  };
}

export interface DocProposalChangeItem {
  changeId: string;
  op: string;
  targetNodeId?: string;
  items?: Array<{ key: string; kind: string; text: string }>;
  blockSuggestions?: DocInlineSuggestionItem[];
}

export interface DocProposalItem {
  id: string;
  targetNodeId?: string;
  authorId: string;
  authorName: string;
  title: string;
  rationale: string | null;
  riskClass: number;
  createdAt: string;
  stale?: boolean;
  changes: DocProposalChangeItem[];
}

interface Props {
  editor: Editor;
  containerRef: RefObject<HTMLDivElement | null>;
  docVersion: number;
  nodeId: string;
  token: string;
  readOnly?: boolean;
  proposals: DocProposalItem[];
  onResolved: (proposalId: string) => void;
  onOpenInbox?: () => void;
  onInboxChanged?: () => void;
}

interface PlacedSuggestion {
  key: string;
  proposal: DocProposalItem;
  change: DocProposalChangeItem;
  suggestion: DocInlineSuggestionItem;
  unitKey: string | null;
  isFirstOfProposal: boolean;
  mode: "overlay" | "ghost";
  top: number;
  left: number;
  width: number;
  height: number;
}

const OP_TEXT: Record<DocInlineSuggestionItem["op"], string> = {
  insert: "建议插入",
  update: "建议修改",
  delete: "建议删除",
  move: "建议移动",
};

function buildBlockElementMap(container: HTMLElement): Map<string, HTMLElement> {
  const map = new Map<string, HTMLElement>();
  for (const el of container.querySelectorAll<HTMLElement>("[data-block-id]")) {
    const id = el.getAttribute("data-block-id");
    if (id && !map.has(id)) map.set(id, el);
  }
  return map;
}

function placedSignature(list: readonly PlacedSuggestion[]): string {
  if (list.length === 0) return "";
  let sig = "";
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    sig += `${item.key}:${item.mode}:${Math.round(item.top)}:${Math.round(item.left)}:${Math.round(item.width)}:${Math.round(item.height)}|`;
  }
  return sig;
}

export function InlineSuggestionsLayer({
  editor,
  containerRef,
  docVersion,
  nodeId,
  token,
  readOnly = false,
  proposals,
  onResolved,
  onOpenInbox,
  onInboxChanged,
}: Props) {
  const [placed, setPlaced] = useState<PlacedSuggestion[]>([]);
  const [activeProposalId, setActiveProposalId] = useState<string | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedByProposal, setSelectedByProposal] = useState<Record<string, Set<string>>>({});

  // 初始化多选条目（默认为全部勾选，避免部分接受误丢其余项）
  useEffect(() => {
    setSelectedByProposal((prev) => {
      const next: Record<string, Set<string>> = {};
      for (const p of proposals) {
        const units: string[] = [];
        for (const ch of p.changes) {
          if (ch.items && ch.items.length >= 2) {
            for (const it of ch.items) units.push(`${ch.changeId}::${it.key}`);
          } else if (ch.changeId) {
            units.push(ch.changeId);
          }
        }
        if (units.length > 0) {
          next[p.id] = prev[p.id] ? new Set([...prev[p.id]!].filter((u) => units.includes(u))) : new Set(units);
        }
      }
      return next;
    });
  }, [proposals]);

  const proposalStats = useMemo(() => {
    const map = new Map<string, { totalUnits: number; isMultiUnit: boolean }>();
    for (const p of proposals) {
      let total = 0;
      for (const ch of p.changes) {
        total += ch.items && ch.items.length >= 2 ? ch.items.length : 1;
      }
      map.set(p.id, { totalUnits: total, isMultiUnit: total >= 2 });
    }
    return map;
  }, [proposals]);

  const proposalsRef = useRef(proposals);
  proposalsRef.current = proposals;
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const lastSigRef = useRef("");
  const lastProposalsRef = useRef<DocProposalItem[] | null>(null);
  const scheduleMeasureRef = useRef<() => void>(() => {});

  // 稳定挂载 ResizeObserver 与编辑器/窗口监听：编辑文档与提案刷新不再重建 observer
  useEffect(() => {
    const container = containerRef.current;
    if (!container || editor.isDestroyed) {
      lastSigRef.current = "";
      scheduleMeasureRef.current = () => {};
      setPlaced((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const dom = editor.view.dom as HTMLElement;
    let raf = 0;

    const measure = () => {
      raf = 0;
      if (editor.isDestroyed) return;
      const curProposals = proposalsRef.current;
      const curNodeId = nodeIdRef.current;
      if (curProposals.length === 0) {
        if (lastSigRef.current !== "") {
          lastSigRef.current = "";
          setPlaced([]);
        }
        return;
      }

      let hasSuggestions = false;
      for (let pIdx = 0; pIdx < curProposals.length && !hasSuggestions; pIdx++) {
        const changes = curProposals[pIdx]!.changes;
        for (let cIdx = 0; cIdx < changes.length; cIdx++) {
          const ch = changes[cIdx]!;
          if (ch.targetNodeId && ch.targetNodeId !== curNodeId) continue;
          if (ch.blockSuggestions && ch.blockSuggestions.length > 0) {
            hasSuggestions = true;
            break;
          }
        }
      }
      if (!hasSuggestions) {
        if (lastSigRef.current !== "") {
          lastSigRef.current = "";
          setPlaced([]);
        }
        return;
      }

      const blockMap = buildBlockElementMap(container);
      const base = container.getBoundingClientRect();
      const domRect = dom.getBoundingClientRect();
      const lastContentEl = dom.lastElementChild as HTMLElement | null;
      const contentBottom = lastContentEl
        ? lastContentEl.getBoundingClientRect().bottom - base.top
        : domRect.top - base.top + 32;
      const list: PlacedSuggestion[] = [];
      let ghostCursorTop = Math.max(0, contentBottom + 12);

      for (const proposal of curProposals) {
        let firstAssigned = false;
        for (const ch of proposal.changes) {
          if (ch.targetNodeId && ch.targetNodeId !== curNodeId) continue;
          const items = ch.blockSuggestions ?? [];
          for (let i = 0; i < items.length; i++) {
            const s = items[i]!;
            const isMulti = Boolean(ch.items && ch.items.length >= 2);
            const unitKey = isMulti && s.itemKey ? `${ch.changeId}::${s.itemKey}` : ch.changeId;
            const targetEl =
              s.op !== "insert" && s.blockId ? (blockMap.get(s.blockId) ?? null) : null;
            if (targetEl) {
              const r = targetEl.getBoundingClientRect();
              list.push({
                key: `${proposal.id}:${ch.changeId}:${i}`,
                proposal,
                change: ch,
                suggestion: s,
                unitKey,
                isFirstOfProposal: !firstAssigned,
                mode: "overlay",
                top: r.top - base.top,
                left: r.left - base.left,
                width: Math.max(120, r.width),
                height: Math.max(28, r.height),
              });
              firstAssigned = true;
              continue;
            }
            const afterEl = s.afterBlockId ? (blockMap.get(s.afterBlockId) ?? null) : null;
            const anchorTop = afterEl
              ? afterEl.getBoundingClientRect().bottom - base.top + 4
              : ghostCursorTop;
            const top = Math.max(anchorTop, list.some((x) => x.mode === "ghost" && Math.abs(x.top - anchorTop) < 72) ? ghostCursorTop : anchorTop);
            ghostCursorTop = top + 92;
            list.push({
              key: `${proposal.id}:${ch.changeId}:${i}`,
              proposal,
              change: ch,
              suggestion: s,
              unitKey,
              isFirstOfProposal: !firstAssigned,
              mode: "ghost",
              top,
              left: 0,
              width: Math.max(200, base.width),
              height: 0,
            });
            firstAssigned = true;
          }
        }
      }
      const nextSig = placedSignature(list);
      if (nextSig === lastSigRef.current && lastProposalsRef.current === curProposals) return;
      lastSigRef.current = nextSig;
      lastProposalsRef.current = curProposals;
      setPlaced(list);
    };

    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(measure);
    };

    scheduleMeasureRef.current = schedule;
    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(dom);
    ro.observe(container);
    editor.on("update", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      scheduleMeasureRef.current = () => {};
      ro.disconnect();
      editor.off("update", schedule);
      window.removeEventListener("resize", schedule);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [editor, containerRef]);

  useEffect(() => {
    scheduleMeasureRef.current();
  }, [docVersion, nodeId, proposals]);

  const handleApprove = useCallback(
    async (proposal: DocProposalItem, partial: boolean) => {
      if (readOnly || busyProposalId) return;
      setBusyProposalId(proposal.id);
      setErrorMsg(null);
      try {
        if (partial) {
          const selected = selectedByProposal[proposal.id] ?? new Set<string>();
          const selections: Array<{ changeId: string; itemKeys?: string[] }> = [];
          for (const ch of proposal.changes) {
            if (ch.items && ch.items.length >= 2) {
              const keys = ch.items
                .filter((it) => selected.has(`${ch.changeId}::${it.key}`))
                .map((it) => it.key);
              if (keys.length === ch.items.length) selections.push({ changeId: ch.changeId });
              else if (keys.length > 0) selections.push({ changeId: ch.changeId, itemKeys: keys });
            } else if (selected.has(ch.changeId)) {
              selections.push({ changeId: ch.changeId });
            }
          }
          if (selections.length === 0) {
            setErrorMsg("请至少勾选一项要接受的修改");
            setBusyProposalId(null);
            return;
          }
          await callOp("proposal.approve", { proposalId: proposal.id, selections }, token);
        } else {
          await callOp("proposal.approve", { proposalId: proposal.id }, token);
        }
        onResolved(proposal.id);
        onInboxChanged?.();
      } catch (e) {
        setErrorMsg(e instanceof Error ? e.message : "接受提案失败");
      } finally {
        setBusyProposalId(null);
      }
    },
    [readOnly, busyProposalId, selectedByProposal, token, onResolved, onInboxChanged],
  );

  const handleReject = useCallback(
    async (proposal: DocProposalItem) => {
      if (readOnly || busyProposalId) return;
      setBusyProposalId(proposal.id);
      setErrorMsg(null);
      try {
        await callOp("proposal.reject", { proposalId: proposal.id }, token);
        onResolved(proposal.id);
        onInboxChanged?.();
      } catch (e) {
        setErrorMsg(e instanceof Error ? e.message : "驳回提案失败");
      } finally {
        setBusyProposalId(null);
      }
    },
    [readOnly, busyProposalId, token, onResolved, onInboxChanged],
  );

  // 文档内快捷键：⌘⇧Enter / Ctrl+Shift+Enter 接受，⌘⇧Backspace / Ctrl+Shift+Backspace 拒绝
  useEffect(() => {
    if (readOnly || proposals.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      if (e.key !== "Enter" && e.key !== "Backspace") return;
      const active = document.activeElement as HTMLElement | null;
      if (active) {
        const tag = active.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (active.closest("[role='dialog']")) return;
      }
      const target = proposals.find((p) => p.id === activeProposalId) ?? proposals[0];
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Enter") {
        void handleApprove(target, false);
      } else {
        void handleReject(target);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [readOnly, proposals, activeProposalId, handleApprove, handleReject]);

  const toggleUnit = (proposalId: string, unitKey: string) => {
    setSelectedByProposal((prev) => {
      const next = new Set(prev[proposalId] ?? []);
      if (next.has(unitKey)) next.delete(unitKey);
      else next.add(unitKey);
      return { ...prev, [proposalId]: next };
    });
  };

  const overlayCount = useMemo(
    () => placed.filter((p) => p.mode === "overlay").length,
    [placed],
  );

  if (placed.length === 0) return null;

  return (
    <div className={styles.layer} data-testid="inline-suggestions-layer">
      {placed.map((item) => {
        const { proposal, suggestion, unitKey, isFirstOfProposal, mode } = item;
        const stats = proposalStats.get(proposal.id) ?? { totalUnits: 1, isMultiUnit: false };
        const selected = selectedByProposal[proposal.id];
        const selectedCount = selected?.size ?? stats.totalUnits;
        const checked = unitKey ? (selected?.has(unitKey) ?? true) : true;
        const busy = busyProposalId === proposal.id;
        const provSource = suggestion.provenance?.source;
        const rationale = suggestion.provenance?.rationale ?? proposal.rationale;
        const hasOverlayDetails = Boolean(
          suggestion.op === "update" || suggestion.op === "delete" || rationale || provSource,
        );
        const hasOverlayError = Boolean(isFirstOfProposal && errorMsg && activeProposalId === proposal.id);
        const isOverlayExpanded =
          hasOverlayError || (hasOverlayDetails && (overlayCount === 1 || expandedKey === item.key));

        const renderControls = () => (
          <div className={styles.actionRow}>
            {stats.isMultiUnit && selectedCount < stats.totalUnits ? (
              <button
                type="button"
                className={styles.acceptBtn}
                disabled={busy}
                onClick={() => void handleApprove(proposal, true)}
              >
                {busy ? "应用中…" : `接受选中 (${selectedCount}/${stats.totalUnits})`}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.acceptBtn}
              disabled={busy}
              data-testid={`inline-suggestion-accept-${proposal.id}`}
              onClick={() => void handleApprove(proposal, false)}
            >
              {busy ? "应用中…" : stats.isMultiUnit ? "接受整单" : "接受"}
            </button>
            <button
              type="button"
              className={styles.rejectBtn}
              disabled={busy}
              data-testid={`inline-suggestion-reject-${proposal.id}`}
              onClick={() => void handleReject(proposal)}
            >
              拒绝
            </button>
            {onOpenInbox && (
              <button type="button" className={styles.ghostBtn} onClick={onOpenInbox}>
                收件箱对比
              </button>
            )}
          </div>
        );

        if (mode === "ghost") {
          return (
            <div
              key={item.key}
              className={styles.ghostCard}
              style={{ top: item.top }}
              data-testid="inline-suggestion-ghost"
              onMouseEnter={() => setActiveProposalId(proposal.id)}
            >
              <div className={styles.ghostHead}>
                <div className={styles.tagGroup}>
                  {stats.isMultiUnit && unitKey && !readOnly && (
                    <label className={styles.checkLabel}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleUnit(proposal.id, unitKey)}
                      />
                    </label>
                  )}
                  <span className={styles.opTag}>{OP_TEXT[suggestion.op]}</span>
                  {proposal.stale && (
                    <span
                      className={styles.staleTag}
                      data-testid="inline-suggestion-stale"
                      title="原文在提案期间已被修改，存在并发冲突，建议前往收件箱对比处理"
                    >
                      存在冲突
                    </span>
                  )}
                  <span>{proposal.authorName}</span>
                </div>
                {isFirstOfProposal && !readOnly && renderControls()}
              </div>
              {suggestion.afterText !== undefined && (
                <p className={styles.previewText}>{suggestion.afterText || "（空块）"}</p>
              )}
              {(rationale || provSource) && (
                <div className={styles.provLine}>
                  {rationale ? `理由：${rationale}` : ""}
                  {rationale && provSource ? " · " : ""}
                  {provSource ? `来源：${provSource}` : ""}
                </div>
              )}
              {isFirstOfProposal && errorMsg && activeProposalId === proposal.id && (
                <span className={styles.errBanner}>{errorMsg}</span>
              )}
            </div>
          );
        }

        return (
          <div
            key={item.key}
            className={styles.overlayCard}
            data-expanded={isOverlayExpanded ? "true" : undefined}
            style={{ top: item.top, left: item.left, width: item.width, height: item.height }}
            data-testid="inline-suggestion-overlay"
            onMouseEnter={() => setActiveProposalId(proposal.id)}
          >
            <div className={styles.floatingHeader}>
              {stats.isMultiUnit && unitKey && !readOnly && (
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleUnit(proposal.id, unitKey)}
                  />
                </label>
              )}
              <span className={styles.opTag}>{OP_TEXT[suggestion.op]}</span>
              {proposal.stale && (
                <span
                  className={styles.staleTag}
                  data-testid="inline-suggestion-stale"
                  title="原文在提案期间已被修改，存在并发冲突，建议前往收件箱对比处理"
                >
                  存在冲突
                </span>
              )}
              <span>{proposal.authorName}</span>
              {hasOverlayDetails && overlayCount > 1 && (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => setExpandedKey((cur) => (cur === item.key ? null : item.key))}
                >
                  {isOverlayExpanded ? "收起" : "预览"}
                </button>
              )}
              {isFirstOfProposal && !readOnly && renderControls()}
            </div>
            {isOverlayExpanded && (
              <div className={styles.diffPanel}>
                {suggestion.op === "delete" && (
                  <p className={`${styles.previewText} ${styles.previewDelete}`}>
                    建议删除：{suggestion.beforeText || "该块"}
                  </p>
                )}
                {suggestion.op === "update" && suggestion.afterText !== undefined && (
                  <p className={styles.previewText}>→ {suggestion.afterText}</p>
                )}
                {(rationale || provSource) && (
                  <span className={styles.provLine}>
                    {rationale ? `理由：${rationale}` : ""}
                    {rationale && provSource ? " · " : ""}
                    {provSource ? `来源：${provSource}` : ""}
                  </span>
                )}
                {isFirstOfProposal && errorMsg && activeProposalId === proposal.id && (
                  <span className={styles.errBanner}>{errorMsg}</span>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
