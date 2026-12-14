import { useEffect, useRef, useState, type FormEvent } from "react";
import { TagInput } from "../components/TagInput.tsx";
import { MAX_TAGS } from "../lib/tags.ts";
import { callOp } from "../lib/api.ts";
import { enqueueOfflineItem, isLikelyNetworkError } from "../lib/offline-queue.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import { BoltIcon, XIcon } from "../components/icons.tsx";
import {
  buildCaptureBlocks,
  captureIsEmpty,
  prepareCaptureDraft,
  CAPTURE_INBOX_PROP,
  CAPTURE_INBOX_TITLE,
  CAPTURE_KIND_LABEL,
  type CaptureDraft,
  type CaptureKind,
} from "./capture-blocks.ts";
import styles from "./QuickCapture.module.css";

interface InboxCandidate {
  id: string;
  spaceId?: string;
  title: string;
  type?: string;
  props?: Record<string, unknown>;
}

interface Props {
  token: string;
  principalId?: string;
  spaceId: string | null;
  /** 侧栏已载入的节点；用来找已有的速记本，省一次往返 */
  nodes: InboxCandidate[];
  initial?: Partial<CaptureDraft>;
  onClose: () => void;
  /** 速记本新建或追加成功后：刷新侧栏 */
  onSaved: (inboxId: string, created: boolean) => void;
  onQueued?: () => void;
  onOpenInbox: (inboxId: string) => void;
}

const KINDS: CaptureKind[] = ["note", "todo", "quote"];

const PLACEHOLDER: Record<CaptureKind, string> = {
  note: "记下此刻的想法…",
  todo: "每行一件事，例如：\n回复设计评审意见\n周五前提交周报",
  quote: "粘贴想留下的原文…",
};

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 快速捕获：任何页面一键记下闪念 / 待办 / 摘录，统一落进「速记本」文档（兼容历史空间的「收集箱」）。
 *
 * 写入走 node.create / node.patchBlocks，和其他编辑一样进审计哈希链、
 * 可撤销；速记本正被别人打开时，服务端会把追加推进协作文档，不会冲掉对方的编辑。
 */
export default function QuickCapture({
  token,
  principalId = "anon",
  spaceId,
  nodes,
  initial,
  onClose,
  onSaved,
  onQueued,
  onOpenInbox,
}: Props) {
  const [kind, setKind] = useState<CaptureKind>(initial?.kind ?? "note");
  const [text, setText] = useState(initial?.text ?? "");
  const [sourceUrl, setSourceUrl] = useState(initial?.sourceUrl ?? "");
  const [sourceTitle, setSourceTitle] = useState(initial?.sourceTitle ?? "");
  const [tags, setTags] = useState(initial?.tags ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
  const [saved, setSaved] = useState<{ inboxId: string; inboxTitle: string; count: number } | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textRef.current?.focus();
  }, [kind, saved, queuedCount]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const draft = prepareCaptureDraft({ kind, text, sourceUrl, sourceTitle, tags });
  const empty = captureIsEmpty(draft);

  async function findInbox(): Promise<{ id: string; title: string } | null> {
    const local = nodes.find(
      (n) =>
        n.type === "doc" &&
        n.props?.[CAPTURE_INBOX_PROP] === true &&
        (!spaceId || !n.spaceId || n.spaceId === spaceId),
    );
    if (local) return { id: local.id, title: local.title.trim() || CAPTURE_INBOX_TITLE };
    // 侧栏可能还没载完（或速记本刚被别处建出来），向服务端再确认一遍
    if (!spaceId) return null;
    let after: { sortKey: string; id: string } | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await callOp<{
        nodes: InboxCandidate[];
        nextCursor: { sortKey: string; id: string } | null;
      }>("node.list", { spaceId, limit: 200, after }, token);
      const hit = page.nodes.find((n) => n.type === "doc" && n.props?.[CAPTURE_INBOX_PROP] === true);
      if (hit) return { id: hit.id, title: hit.title.trim() || CAPTURE_INBOX_TITLE };
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
    return null;
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (empty || saving) return;
    if (draft.tags.length > MAX_TAGS) {
      setError("最多添加 50 个标签");
      return;
    }
    if (!spaceId) {
      setError("工作空间还没加载好，请稍后再试。");
      return;
    }

    const localInbox = nodes.find(
      (n) =>
        n.type === "doc" &&
        n.props?.[CAPTURE_INBOX_PROP] === true &&
        (!spaceId || !n.spaceId || n.spaceId === spaceId),
    );
    const saveOfflineDraft = () => {
      try {
        enqueueOfflineItem(principalId, {
          kind: "capture",
          spaceId,
          preferredInboxId: localInbox?.id ?? null,
          captureKind: kind,
          text: draft.text,
          tags: draft.tags,
          sourceUrl: sourceUrl || undefined,
          sourceTitle: sourceTitle || undefined,
        });
      } catch (error) {
        setError(error instanceof Error ? error.message : "保存离线速记失败");
        return;
      }
      setQueuedCount((n) => n + 1);
      setError(null);
      setText("");
      setTags([]);
      setSourceUrl("");
      setSourceTitle("");
      onQueued?.();
    };

    if (typeof navigator !== "undefined" && !navigator.onLine) {
      saveOfflineDraft();
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const blocks = buildCaptureBlocks(draft);
      const existingInbox = await findInbox();
      let targetId: string;
      let targetTitle: string;
      let created = false;
      if (existingInbox) {
        await callOp(
          "node.patchBlocks",
          {
            nodeId: existingInbox.id,
            patches: blocks.map((block) => ({ op: "insert", block })),
            ...(draft.tags.length ? { captureTags: draft.tags } : {}),
            rationale: `快速捕获：${CAPTURE_KIND_LABEL[kind]}`,
          },
          token,
        );
        targetId = existingInbox.id;
        targetTitle = existingInbox.title;
      } else {
        const res = await callOp<{ node: { id: string; title?: string } }>(
          "node.create",
          {
            spaceId,
            type: "doc",
            title: CAPTURE_INBOX_TITLE,
            props: { [CAPTURE_INBOX_PROP]: true },
            tags: draft.tags,
            blocks,
          },
          token,
        );
        targetId = res.node.id;
        targetTitle = res.node.title?.trim() || CAPTURE_INBOX_TITLE;
        created = true;
      }
      onSaved(targetId, created);
      setSaved((prev) => ({
        inboxId: targetId,
        inboxTitle: targetTitle,
        count: (prev?.count ?? 0) + 1,
      }));
      setText("");
      setTags([]);
      setSourceUrl("");
      setSourceTitle("");
    } catch (err) {
      if (isLikelyNetworkError(err)) {
        saveOfflineDraft();
      } else {
        setError(`没有存进速记本：${errText(err)}`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className={styles.backdrop} onClick={onClose} aria-hidden />
      <div className={styles.sheet} role="dialog" aria-modal="true" aria-labelledby="quick-capture-title">
        <div className={styles.grab} aria-hidden />
        <header className={styles.header}>
          <span className={styles.badge} aria-hidden>
            <BoltIcon />
          </span>
          <div className={styles.titleGroup}>
            <h2 id="quick-capture-title" className={styles.title}>快速捕获</h2>
            <p className={styles.subtitle}>先记下来，稍后到「{CAPTURE_INBOX_TITLE}」里整理</p>
          </div>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="关闭快速捕获">
            <XIcon size={20} />
          </button>
        </header>

        <form className={styles.body} onSubmit={submit}>
          <div className={styles.kinds} role="radiogroup" aria-label="捕获类型">
            {KINDS.map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                data-active={kind === k}
                className={styles.kind}
                onClick={() => setKind(k)}
              >
                {CAPTURE_KIND_LABEL[k]}
              </button>
            ))}
          </div>

          <textarea
            id="quick-capture-content"
            name="captureContent"
            ref={textRef}
            className={styles.textarea}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={PLACEHOLDER[kind]}
            rows={kind === "todo" ? 5 : 4}
            aria-label={`${CAPTURE_KIND_LABEL[kind]}内容`}
          />

          <TagInput token={token} value={tags} onChange={setTags} disabled={saving} label="速记标签" />

          {kind !== "todo" && (
            <div className={styles.sourceRow}>
              <input
                id="quick-capture-source-url"
                name="captureSourceUrl"
                className={styles.input}
                type="url"
                inputMode="url"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                placeholder="来源链接（可选）"
                aria-label="来源链接"
              />
              <input
                id="quick-capture-source-title"
                name="captureSourceTitle"
                className={styles.input}
                value={sourceTitle}
                onChange={(e) => setSourceTitle(e.target.value)}
                placeholder="来源标题（可选）"
                aria-label="来源标题"
              />
            </div>
          )}

          {error && <div className={styles.error} role="alert">{error}</div>}
          {queuedCount > 0 && !error && (
            <div className={styles.success} role="status" data-testid="quick-capture-queued">
              <span>
                当前离线，已存入本地离线队列（{queuedCount} 条），恢复联网后将自动同步至「{CAPTURE_INBOX_TITLE}」
              </span>
            </div>
          )}
          {saved && !error && (
            <div className={styles.success} role="status" data-testid="quick-capture-success">
              <span>
                已存入「{saved.inboxTitle}」{saved.count > 1 ? `（本次共 ${saved.count} 条）` : ""}
              </span>
              <button
                type="button"
                className={styles.linkBtn}
                data-testid="quick-capture-open-inbox"
                onClick={() => onOpenInbox(saved.inboxId)}
              >
                立即打开查看 →
              </button>
            </div>
          )}

          <footer className={styles.footer}>
            <span className={styles.hint}>
              <kbd>{formatShortcut("Mod+Enter")}</kbd> 保存 · <kbd>{formatShortcut("Esc")}</kbd> 关闭
            </span>
            <button type="submit" className={styles.primaryBtn} disabled={empty || saving}>
              {saving ? "保存中…" : "存入速记本"}
            </button>
          </footer>
        </form>
      </div>
    </>
  );
}
