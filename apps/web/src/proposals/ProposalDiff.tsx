import styles from "./ProposalDiff.module.css";

export type EffectKind = "add" | "remove" | "change" | "move" | "info" | "warn";

export interface ChangeEffect {
  kind: EffectKind;
  text: string;
}

export interface ChangeDescription {
  op: string;
  effects: ChangeEffect[];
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
  "node.delete": "删除页面",
  "node.move": "移动页面",
  "node.setBlocks": "替换正文",
  "node.patchBlocks": "修改正文",
  "space.create": "创建空间",
  "grant.create": "授予权限",
  "grant.revoke": "撤销权限",
};

interface Props {
  changes: ChangeDescription[];
}

export default function ProposalDiff({ changes }: Props) {
  if (!changes || changes.length === 0) {
    return (
      <section className={styles.container}>
        <h4 className={styles.title}>变更说明</h4>
        <p className={styles.empty}>暂无变更详情</p>
      </section>
    );
  }

  return (
    <section className={styles.container}>
      <h4 className={styles.title}>变更说明</h4>
      <div className={styles.groups}>
        {changes.map((change, idx) => {
          const opName = OP_LABEL[change.op] ?? "变更项";
          return (
            <div key={idx} className={styles.card}>
              {changes.length > 1 && (
                <div className={styles.cardHeader}>
                  <span className={styles.cardLabel}>{opName}</span>
                </div>
              )}
              {change.effects.length === 0 ? (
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
