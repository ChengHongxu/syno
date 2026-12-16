import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, DialogFooter, Modal } from "@syno/ui";
import { callOp } from "../lib/api.ts";
import styles from "./SpaceGuidelinesModal.module.css";

export interface SpaceGuidelineItem {
  id: string;
  spaceId: string;
  title: string;
  ruleText: string;
  sourceProposalId: string | null;
  createdBy: string;
  createdByName: string;
  enabled: boolean;
  createdAt: string;
}

export interface SpaceGuidelinesModalProps {
  open: boolean;
  token: string;
  spaceId: string;
  spaceName?: string | null;
  readOnly?: boolean;
  onClose: () => void;
}

export function SpaceGuidelinesContent({ token, spaceId, readOnly = false }: Pick<SpaceGuidelinesModalProps, "token" | "spaceId" | "readOnly">) {
  const [guidelines, setGuidelines] = useState<SpaceGuidelineItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [ruleText, setRuleText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadGuidelines = useCallback(async () => {
    if (!spaceId) return;
    setLoading(true);
    setError(null);
    try {
      const data = await callOp<{ guidelines: SpaceGuidelineItem[] }>(
        "space.listGuidelines",
        { spaceId },
        token,
      );
      setGuidelines(Array.isArray(data.guidelines) ? data.guidelines : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载空间协作准则失败");
    } finally {
      setLoading(false);
    }
  }, [spaceId, token]);

  useEffect(() => {
    setTitle("");
    setRuleText("");
    void loadGuidelines();
  }, [loadGuidelines]);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    const t = title.trim();
    const r = ruleText.trim();
    if (!t || !r || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await callOp<{ guideline: SpaceGuidelineItem }>(
        "space.addGuideline",
        { spaceId, title: t, ruleText: r },
        token,
      );
      setGuidelines((prev) => [res.guideline, ...prev]);
      setTitle("");
      setRuleText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加协作准则失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(guidelineId: string) {
    if (deletingId) return;
    setDeletingId(guidelineId);
    setError(null);
    try {
      await callOp(
        "space.deleteGuideline",
        { spaceId, guidelineId },
        token,
      );
      setGuidelines((prev) => prev.filter((g) => g.id !== guidelineId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除协作准则失败");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className={styles.root}>
      <p className={styles.intro}>
        持久化记录本空间的团队风格、禁忌与规范。Agent 在修改本空间文档前将自动读取并遵守这些准则；驳回提案时也可一键沉淀为准则。
      </p>

      {error && (
        <div className={styles.errorBox} role="alert">
          {error}
        </div>
      )}

      {!readOnly && (
        <form
          className={styles.addForm}
          data-testid="space-guideline-form"
          onSubmit={(e) => void handleAdd(e)}
        >
          <input
            type="text"
            className={styles.input}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="准则标题，例如：API 变更需保持向后兼容"
            aria-label="准则标题"
            maxLength={200}
            disabled={submitting}
          />
          <textarea
            className={styles.textarea}
            rows={2}
            value={ruleText}
            onChange={(e) => setRuleText(e.target.value)}
            placeholder="详细描述规则要求或禁止项，供人类与 Agent 共同遵守…"
            aria-label="准则内容"
            maxLength={4000}
            disabled={submitting}
          />
          {(title || ruleText) && (
            <div className={styles.formActions} style={{ gap: "var(--space-sm)" }}>
              <Button type="button" variant="ghost" size="sm" disabled={submitting}
                onClick={() => { setTitle(""); setRuleText(""); setError(null); }}>
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={submitting || !title.trim() || !ruleText.trim()}
                data-testid="space-guideline-submit"
              >
                {submitting ? "保存中…" : "添加准则"}
              </Button>
            </div>
          )}
        </form>
      )}

      {loading ? (
        <p className={styles.mutedText}>正在加载空间协作准则…</p>
      ) : guidelines.length === 0 ? (
        <p className={styles.emptyText} data-testid="space-guidelines-empty">
          当前空间还没有生效的协作准则。
        </p>
      ) : (
        <ul className={styles.list} data-testid="space-guidelines-list">
          {guidelines.map((g) => (
            <li key={g.id} className={styles.item}>
              <div className={styles.itemHead}>
                <div className={styles.itemTitleRow}>
                  <span className={styles.itemTitle}>{g.title}</span>
                  {g.sourceProposalId && (
                    <span className={styles.sourceBadge}>来自提案驳回</span>
                  )}
                </div>
                {!readOnly && (
                  <button
                    type="button"
                    className={styles.deleteBtn}
                    disabled={deletingId === g.id}
                    data-testid={`delete-guideline-${g.id}`}
                    onClick={() => void handleDelete(g.id)}
                  >
                    {deletingId === g.id ? "停用中…" : "停用"}
                  </button>
                )}
              </div>
              <p className={styles.ruleText}>{g.ruleText}</p>
              <span className={styles.itemMeta}>
                {g.createdByName} · {new Date(g.createdAt).toLocaleDateString("zh-CN")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function SpaceGuidelinesModal({ open, token, spaceId, spaceName, readOnly, onClose }: SpaceGuidelinesModalProps) {
  return (
    <Modal open={open} onClose={onClose} title={spaceName ? `空间协作准则 · ${spaceName}` : "空间协作准则"} size="md"
      footer={<DialogFooter><Button type="button" variant="default" size="sm" onClick={onClose}>关闭</Button></DialogFooter>}>
      {open && <div data-testid="space-guidelines-modal">
        <SpaceGuidelinesContent key={spaceId} token={token} spaceId={spaceId} readOnly={readOnly} />
      </div>}
    </Modal>
  );
}
