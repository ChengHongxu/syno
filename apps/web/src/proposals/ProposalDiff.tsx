import { EmptyState } from "@syno/ui";
import { useEffect, useRef } from "react";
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

export interface ChangeDescription {
  changeId: string;
  op: string;
  targetTitle?: string;
  targetNodeId?: string;
  effects: ChangeEffect[];
  items?: SelectableItem[];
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

const OP_LABEL: Record<string, string> = {
  "node.create": "新建页面",
  "node.delete": "删除页面",
  "node.move": "移动页面",
  "node.setBlocks": "替换正文",
  "node.patchBlocks": "修改正文",
  "node.updateTitle": "重命名页面",
  "record.create": "新建记录",
  "record.update": "修改记录",
  "collection.updateSchema": "修改字段定义",
  "file.delete": "删除文件",
  "space.create": "创建空间",
  "grant.create": "授予权限",
  "grant.revoke": "撤销权限",
};

interface Props {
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

function GroupCheckbox({
  checked,
  indeterminate,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  indeterminate: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      className={styles.checkbox}
      checked={checked}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

export default function ProposalDiff({
  changes,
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
        {changes.map((change, idx) => {
          const opName = OP_LABEL[change.op] ?? "变更项";
          const nodePath = change.targetNodeId ? getNodePath?.(change.targetNodeId) : undefined;
          const location = nodePath ?? change.targetTitle;
          const headerText = location ? `${opName} · ${location}` : opName;
          const hasSubItems = Boolean(change.items && change.items.length >= 2);
          const groupUnitIds = hasSubItems
            ? change.items!.map((it) => `${change.changeId}::${it.key}`)
            : [change.changeId];
          const groupCheckedCount = selectedUnits
            ? groupUnitIds.filter((u) => selectedUnits.has(u)).length
            : groupUnitIds.length;
          const allGroupChecked = groupCheckedCount === groupUnitIds.length;
          const someGroupChecked = groupCheckedCount > 0 && !allGroupChecked;
          const showCardHeader = changes.length > 1 || Boolean(change.stale || location);
          const cardUnchecked = selectable && groupCheckedCount === 0;

          return (
            <div
              key={change.changeId || idx}
              className={styles.card}
              data-unchecked={cardUnchecked || undefined}
            >
              {showCardHeader && (
                <div className={styles.cardHeader}>
                  {selectable && selectedUnits && onToggleGroup ? (
                    <label className={styles.cardCheckLabel}>
                      <GroupCheckbox
                        checked={allGroupChecked}
                        indeterminate={someGroupChecked}
                        ariaLabel={`选择 ${headerText}`}
                        onChange={(next) => onToggleGroup(groupUnitIds, next)}
                      />
                      <span className={styles.cardLabel}>{headerText}</span>
                    </label>
                  ) : (
                    <span className={styles.cardLabel}>{headerText}</span>
                  )}
                  <div className={styles.cardHeaderRight}>
                    {change.stale && (
                      <span
                        className={styles.changeStaleBadge}
                        title={
                          change.staleBlockIds && change.staleBlockIds.length > 0
                            ? `冲突块：${change.staleBlockIds.join(", ")}`
                            : "该变更对应的文档内容在提案后已有并发修改"
                        }
                      >
                        存在并发冲突
                      </span>
                    )}
                    {selectable && hasSubItems && (
                      <span className={styles.cardCount}>
                        {groupCheckedCount} / {groupUnitIds.length}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {selectable && hasSubItems && selectedUnits && onToggleUnit ? (
                <div className={styles.effectList}>
                  {change.items!.map((item) => {
                    const unitId = `${change.changeId}::${item.key}`;
                    const checked = selectedUnits.has(unitId);
                    return (
                      <label
                        key={item.key}
                        className={styles.effectRow}
                        data-kind={item.kind}
                        data-selectable=""
                        data-unchecked={!checked || undefined}
                      >
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={checked}
                          onChange={() => onToggleUnit(unitId)}
                        />
                        <span
                          className={styles.sigil}
                          data-kind={item.kind}
                          title={KIND_LABEL[item.kind]}
                          aria-label={KIND_LABEL[item.kind]}
                        >
                          {KIND_SIGIL[item.kind]}
                        </span>
                        <span className={styles.effectText}>{item.text}</span>
                      </label>
                    );
                  })}
                </div>
              ) : change.effects.length === 0 ? (
                <div className={styles.effectRow} data-kind="info">
                  <span className={styles.sigil} data-kind="info" aria-label="说明">
                    ·
                  </span>
                  <span className={styles.effectText}>执行「{opName}」操作</span>
                </div>
              ) : (
                <div className={styles.effectList}>
                  {change.effects.map((effect, i) => (
                    <div key={i} className={styles.effectRow} data-kind={effect.kind}>
                      <span
                        className={styles.sigil}
                        data-kind={effect.kind}
                        title={KIND_LABEL[effect.kind]}
                        aria-label={KIND_LABEL[effect.kind]}
                      >
                        {KIND_SIGIL[effect.kind]}
                      </span>
                      <span className={styles.effectText}>{effect.text}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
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
