import { isBlockTree, type BlockTree } from "@syno/blocks";
import { Badge, Checkbox, EmptyState } from "@syno/ui";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { callOp } from "../lib/api.ts";
import { AppLink } from "../router/AppLink.tsx";
import { blockContext, diffText, insertionContext, type InsertionAnchors } from "./inline-diff.ts";
import { inboxDocumentKey, type InboxDocument, type InboxDocuments } from "./inbox-documents.ts";
import { operationLabel } from "./operation-labels.ts";
import styles from "./ProposalDiff.module.css";

export type EffectKind = "add" | "remove" | "change" | "move" | "info" | "warn";

export interface ChangeEffect {
  kind: EffectKind;
  text: string;
}

export interface SelectableItem {
  key: string;
  kind: EffectKind;
  text: string;
}

interface BlockSuggestion extends InsertionAnchors {
  itemKey?: string;
  op: "insert" | "update" | "delete" | "move";
  blockId?: string;
  beforeText?: string;
  afterText?: string;
}

export interface ChangeDescription {
  changeId: string;
  op: string;
  targetTitle?: string;
  targetNodeId?: string;
  effects: ChangeEffect[];
  items?: SelectableItem[];
  blockSuggestions?: BlockSuggestion[];
  stale?: boolean;
  staleBlockIds?: string[];
}

export interface ProposalStaleConflict {
  nodeId: string;
  blockIds: string[];
}

export interface ProposalReviewFinding {
  severity: "info" | "low" | "medium" | "high" | "critical";
  category: string;
  blockId?: string;
  message: string;
}

export interface ProposalReview {
  id: string;
  proposalId: string;
  reviewerPrincipalId: string;
  reviewerName: string;
  reviewerKind: "human" | "agent" | "service";
  verdict: "pass" | "warn" | "block_recommended";
  riskSummary: string;
  findings: ProposalReviewFinding[];
  createdAt: string;
}

export interface ProposalResolution {
  acceptedCount: number;
  skippedCount: number;
  acceptedItems: string[];
  skippedItems: string[];
}

/** 计算一份待审提案中所有可独立勾选的条目 ID 列表 */
export function collectSelectableUnits(changes: ChangeDescription[]): string[] {
  const units: string[] = [];
  for (const ch of changes) {
    if (ch.items && ch.items.length >= 2) {
      for (const it of ch.items) {
        units.push(`${ch.changeId}::${it.key}`);
      }
    } else if (ch.changeId) {
      units.push(ch.changeId);
    }
  }
  return units;
}

/** 把当前勾选的条目集合还原成 proposal.approve 所需的 selections 参数 */
export function buildProposalSelections(
  changes: ChangeDescription[],
  selectedUnits: ReadonlySet<string>,
): Array<{ changeId: string; itemKeys?: string[] }> {
  const out: Array<{ changeId: string; itemKeys?: string[] }> = [];
  for (const ch of changes) {
    if (ch.items && ch.items.length >= 2) {
      const chosenKeys = ch.items
        .filter((it) => selectedUnits.has(`${ch.changeId}::${it.key}`))
        .map((it) => it.key);
      if (chosenKeys.length === ch.items.length) {
        out.push({ changeId: ch.changeId });
      } else if (chosenKeys.length > 0) {
        out.push({ changeId: ch.changeId, itemKeys: chosenKeys });
      }
    } else if (selectedUnits.has(ch.changeId)) {
      out.push({ changeId: ch.changeId });
    }
  }
  return out;
}

const KIND_SIGIL: Record<EffectKind, string> = {
  add: "+",
  remove: "−",
  change: "~",
  move: "→",
  warn: "!",
  info: "·",
};

const KIND_LABEL: Record<EffectKind, string> = {
  add: "新增",
  remove: "删除",
  change: "修改",
  move: "移动",
  warn: "注意",
  info: "说明",
};

interface Props {
  token: string;
  documents: InboxDocuments;
  changes: ChangeDescription[];
  getNodePath?: (nodeId: string) => string | undefined;
  selectable?: boolean;
  totalUnits?: number;
  selectedUnits?: ReadonlySet<string>;
  onToggleUnit?: (unitId: string) => void;
  onToggleGroup?: (unitIds: string[], check: boolean) => void;
  onSelectAll?: () => void;
  onClearAll?: () => void;
}

export function useInboxDocument(cache: InboxDocuments, token: string, nodeId?: string) {
  const key = nodeId ? inboxDocumentKey(token, nodeId) : undefined;
  const [result, setResult] = useState<{ cache: InboxDocuments; key: string; document?: InboxDocument }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key || !nodeId) return;
    let active = true;
    let request = cache.get(key);
    if (!request) {
      request = callOp<{ text: string; doc: unknown }>("node.get", { nodeId }, token)
        .then(({ text, doc }) => ({ text, doc: isBlockTree(doc) ? doc : undefined }));
      cache.set(key, request);
      if (cache.size > 20) cache.delete(cache.keys().next().value!);
    }
    void request.then(
      (document) => { if (active) setResult({ cache, key, document }); },
      () => {
        if (cache.get(key) === request) cache.delete(key);
        if (active) setResult({ cache, key });
      },
    );
    return () => { active = false; };
  }, [cache, key, nodeId, token, attempt]);

  const current = result?.cache === cache && result.key === key ? result : undefined;
  return {
    document: current?.document,
    loading: Boolean(key && !current),
    error: Boolean(current && !current.document),
    retry() {
      setResult(undefined);
      setAttempt((value) => value + 1);
    },
  };
}

function hasTextPreview(suggestion: BlockSuggestion) {
  return (suggestion.op === "insert" && suggestion.afterText !== undefined)
    || (suggestion.op === "delete" && suggestion.beforeText !== undefined)
    || (suggestion.op === "update" && suggestion.afterText !== undefined);
}

function BlockPreview({ suggestion, document, nodeId, patch }: {
  suggestion: BlockSuggestion;
  document?: BlockTree;
  nodeId?: string;
  patch: boolean;
}) {
  const { op, beforeText, afterText } = suggestion;
  const anchor = op === "insert"
    ? suggestion.targetBlockId ?? suggestion.afterBlockId ?? suggestion.beforeBlockId ?? suggestion.parentBlockId
    : suggestion.blockId;
  const context = document && (op === "insert"
    ? insertionContext(document, suggestion, patch)
    : op === "update" && anchor ? blockContext(document, anchor) : undefined);
  const insertLocation = op === "insert" && suggestion.afterBlockId === null
    && !anchor && (patch ? "插入位置　正文末尾" : "插入位置　正文开头");
  const spans = useMemo(() => diffText(beforeText ?? "", afterText ?? ""), [beforeText, afterText]);
  function line(label: string, kind: "remove" | "add") {
    return (
      <span className={styles.diffLine} data-line={kind}>
        <span className={styles.diffLabel}>{label}</span>
        <span>{spans.filter((span) => span.kind === "equal" || span.kind === kind).map((span, i) => {
          if (span.kind === "equal") return span.text;
          return kind === "remove" ? <del key={i}>{span.text}</del> : <ins key={i}>{span.text}</ins>;
        })}{(kind === "remove" ? beforeText : afterText) ? null : "（空）"}</span>
      </span>
    );
  }

  return (
    <span className={styles.blockPreview}>
      {insertLocation && <span className={styles.contextLine}>{insertLocation}</span>}
      {context?.before && <span className={styles.contextLine}>上一段　{context.before}</span>}
      {op === "insert" && !context?.before && anchor && nodeId && (
        <AppLink className={styles.targetLink} to={{ kind: "shortPage", nodeId, blockId: anchor }}>在原文中查看定位锚点 ↗</AppLink>
      )}
      {op !== "insert" && beforeText !== undefined && line(op === "delete" ? "删除" : "修改前", "remove")}
      {op !== "delete" && line(op === "insert" ? "插入" : "修改后", "add")}
      {context?.after && <span className={styles.contextLine}>下一段　{context.after}</span>}
    </span>
  );
}

function EffectRow({ kind, children, label, unchecked }: {
  kind: EffectKind;
  children: ReactNode;
  label?: ReactNode;
  unchecked?: boolean;
}) {
  const Row = label ? "label" : "div";
  return (
    <Row className={styles.effectRow} data-kind={kind} data-selectable={label ? "" : undefined} data-unchecked={unchecked || undefined}>
      {label}
      <span className={styles.sigil} data-kind={kind} title={KIND_LABEL[kind]} aria-label={KIND_LABEL[kind]}>{KIND_SIGIL[kind]}</span>
      <span className={styles.effectText}>{children}</span>
    </Row>
  );
}

function ChangeCard({ change, document, selection }: {
  change: ChangeDescription;
  document?: BlockTree;
  selection: Pick<Props, "selectable" | "selectedUnits" | "onToggleUnit" | "onToggleGroup">;
}) {
  const { selectable, selectedUnits, onToggleUnit, onToggleGroup } = selection;
  const opName = operationLabel(change.op) ?? "变更项";
  const items = change.items && change.items.length >= 2 ? change.items : undefined;
  const unitIds = items ? items.map((item) => `${change.changeId}::${item.key}`) : [change.changeId];
  const checkedCount = selectedUnits ? unitIds.filter((id) => selectedUnits.has(id)).length : unitIds.length;
  const allChecked = checkedCount === unitIds.length;
  const suggestions = (change.blockSuggestions ?? []).filter(hasTextPreview);
  const patch = change.op === "node.patchBlocks";
  function preview(suggestion: BlockSuggestion) {
    return <BlockPreview suggestion={suggestion} document={document} nodeId={change.targetNodeId} patch={patch} />;
  }

  return (
    <div className={styles.card} data-unchecked={selectable && checkedCount === 0 || undefined}>
      <div className={styles.cardHeader}>
        <label className={styles.cardCheckLabel}>
          {selectable && onToggleGroup && (
            <Checkbox checked={allChecked} indeterminate={checkedCount > 0 && !allChecked}
              aria-label={`选择 ${opName}`} onChange={(event) => onToggleGroup(unitIds, event.currentTarget.checked)} />
          )}
          <span className={styles.cardLabel}>{opName}</span>
        </label>
        {change.stale && <Badge tone="warning">存在并发冲突</Badge>}
        {selectable && items && <span className={styles.cardCount}>{checkedCount} / {unitIds.length}</span>}
      </div>
      <div className={styles.effectList}>
        {items ? items.map((item) => {
          const id = `${change.changeId}::${item.key}`;
          const checked = selectedUnits?.has(id) ?? true;
          const suggestion = suggestions.find((entry) => entry.itemKey === item.key);
          return (
            <EffectRow key={item.key} kind={item.kind} unchecked={selectable && !checked}
              label={selectable && onToggleUnit && <Checkbox checked={checked} aria-label={item.text} onChange={() => onToggleUnit(id)} />}>
              {item.text}
              {suggestion && preview(suggestion)}
            </EffectRow>
          );
        }) : (
          <>
            {change.effects.map((effect, index) => <EffectRow key={index} kind={effect.kind}>{effect.text}</EffectRow>)}
            {suggestions.map((suggestion, index) => <EffectRow key={index} kind={suggestion.op === "update" ? "change" : suggestion.op === "delete" ? "remove" : "add"}>
              {preview(suggestion)}
            </EffectRow>)}
            {!change.effects.length && !suggestions.length && <EffectRow kind="info">执行「{opName}」操作</EffectRow>}
          </>
        )}
      </div>
    </div>
  );
}

function TargetGroup({ changes, token, documents, getNodePath, ...selection }: Pick<Props,
  "changes" | "token" | "documents" | "getNodePath" | "selectable" | "selectedUnits" | "onToggleUnit" | "onToggleGroup">) {
  const first = changes[0]!;
  const target = first.targetNodeId;
  const title = (target ? getNodePath?.(target) : undefined) ?? first.targetTitle ?? "变更目标";
  const needsContext = changes.some((change) => change.blockSuggestions?.some((suggestion) =>
    hasTextPreview(suggestion) && (suggestion.op === "insert" && (suggestion.afterBlockId !== undefined
      || suggestion.parentBlockId !== undefined || suggestion.beforeBlockId)
      || suggestion.op === "update" && suggestion.blockId)));
  const { document } = useInboxDocument(documents, token, needsContext ? target : undefined);
  const record = changes.some((change) => change.op.startsWith("record."));
  return (
    <section className={styles.targetGroup} aria-label={title}>
      {(target || first.targetTitle) && <div className={styles.targetHeader}>
        <h5>{title}</h5>
        {target && <AppLink className={styles.targetLink} to={{ kind: "shortPage", nodeId: target }}>
          {record ? "打开目标" : "打开原文档"} <span aria-hidden="true">↗</span>
        </AppLink>}
      </div>}
      {changes.map((change, index) => <ChangeCard key={change.changeId || index} change={change} document={document?.doc} selection={selection} />)}
    </section>
  );
}

export default function ProposalDiff({
  changes,
  token,
  documents,
  getNodePath,
  selectable = false,
  totalUnits = 0,
  selectedUnits,
  onToggleUnit,
  onToggleGroup,
  onSelectAll,
  onClearAll,
}: Props) {
  if (!changes || changes.length === 0) {
    return (
      <section className={styles.container}>
        <h4 className={styles.title}>变更说明</h4>
        <EmptyState>暂无变更详情</EmptyState>
      </section>
    );
  }

  const chosenCount = selectedUnits?.size ?? 0;
  const targets = new Map<string, ChangeDescription[]>();
  changes.forEach((change, index) => {
    const key = change.targetNodeId ? `node:${change.targetNodeId}` : `change:${index}`;
    const target = targets.get(key) ?? [];
    target.push(change);
    targets.set(key, target);
  });

  return (
    <section className={styles.container}>
      <div className={styles.headerBar}>
        <h4 className={styles.title}>变更说明</h4>
        {selectable && selectedUnits && (
          <div className={styles.selectionToolbar} aria-label="条目选择栏">
            <span className={styles.selectionSummary}>
              已选 {chosenCount} / {totalUnits} 项
            </span>
            <button
              type="button"
              className={styles.quickBtn}
              onClick={onSelectAll}
              disabled={chosenCount === totalUnits}
            >
              全选
            </button>
            <button
              type="button"
              className={styles.quickBtn}
              onClick={onClearAll}
              disabled={chosenCount === 0}
            >
              全不选
            </button>
          </div>
        )}
      </div>

      <div className={styles.groups}>
        {[...targets].map(([key, group]) => (
          <TargetGroup key={key} changes={group} token={token} documents={documents} getNodePath={getNodePath}
            selectable={selectable} selectedUnits={selectedUnits} onToggleUnit={onToggleUnit} onToggleGroup={onToggleGroup} />
        ))}
      </div>
    </section>
  );
}

/** 已处理的「部分接受」提案明细回放视图 */
export function ProposalResolutionView({ resolution }: { resolution: ProposalResolution }) {
  return (
    <section className={styles.container}>
      <div className={styles.headerBar}>
        <h4 className={styles.title}>部分接受明细</h4>
        <span className={styles.selectionSummary}>
          执行 {resolution.acceptedCount} 项 · 跳过 {resolution.skippedCount} 项
        </span>
      </div>
      <div className={styles.groups}>
        {resolution.acceptedItems.length > 0 && (
          <div className={styles.card}>
            <div className={styles.cardHeader}>
              <span className={styles.cardLabel}>已接受并执行（{resolution.acceptedCount} 项）</span>
            </div>
            <div className={styles.effectList}>
              {resolution.acceptedItems.map((text, idx) => (
                <div key={idx} className={styles.effectRow} data-kind="add">
                  <span className={styles.sigil} data-kind="add" aria-label="已执行">
                    +
                  </span>
                  <span className={styles.effectText}>{text}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {resolution.skippedItems.length > 0 && (
          <div className={styles.card} data-unchecked="">
            <div className={styles.cardHeader}>
              <span className={styles.cardLabel}>未接受已跳过（{resolution.skippedCount} 项）</span>
            </div>
            <div className={styles.effectList}>
              {resolution.skippedItems.map((text, idx) => (
                <div key={idx} className={styles.effectRow} data-kind="remove" data-unchecked="">
                  <span className={styles.sigil} data-kind="move" aria-label="已跳过">
                    −
                  </span>
                  <span className={styles.effectText}>{text}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

const VERDICT_LABEL: Record<ProposalReview["verdict"], string> = {
  pass: "通过",
  warn: "需注意",
  block_recommended: "建议拦截",
};

const SEVERITY_LABEL: Record<ProposalReviewFinding["severity"], string> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "提示",
};

/** Critic Agent 或审阅人的初审批注卡片 */
export function ProposalReviewsSection({ reviews }: { reviews?: ProposalReview[] }) {
  if (!reviews || reviews.length === 0) return null;
  return (
    <section className={styles.reviewsSection} data-testid="proposal-critic-reviews">
      <div className={styles.headerBar}>
        <h4 className={styles.title}>Critic Agent 初审批注（{reviews.length}）</h4>
      </div>
      <div className={styles.reviewList}>
        {reviews.map((rev) => (
          <article
            key={rev.id}
            className={styles.reviewCard}
            data-verdict={rev.verdict}
            data-testid={`proposal-review-card-${rev.id}`}
          >
            <div className={styles.reviewHead}>
              <div className={styles.reviewReviewerRow}>
                <span className={styles.verdictBadge} data-verdict={rev.verdict}>
                  {VERDICT_LABEL[rev.verdict] ?? rev.verdict}
                </span>
                <span className={styles.reviewerName}>{rev.reviewerName}</span>
                {rev.reviewerKind === "agent" && (
                  <span className={styles.criticTag}>Critic AI</span>
                )}
              </div>
              <span className={styles.reviewTime}>
                {new Date(rev.createdAt).toLocaleString("zh-CN")}
              </span>
            </div>
            <p className={styles.reviewSummary}>{rev.riskSummary}</p>
            {rev.findings.length > 0 && (
              <ul className={styles.findingList} aria-label="初审发现项">
                {rev.findings.map((f, idx) => (
                  <li key={idx} className={styles.findingItem}>
                    <span className={styles.severityTag} data-severity={f.severity}>
                      {SEVERITY_LABEL[f.severity] ?? f.severity}
                    </span>
                    <div className={styles.findingBody}>
                      <span className={styles.findingMeta}>
                        {f.category}
                        {f.blockId ? ` · 块 ${f.blockId.slice(-6)}` : ""}
                      </span>
                      <span className={styles.findingMessage}>{f.message}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
