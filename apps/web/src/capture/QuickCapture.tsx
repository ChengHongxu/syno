import { Button, DialogFooter, DropdownMenu, MenuItem, ModalShell } from "@syno/ui";
import { CAPTURE_NOTEBOOK_TITLE } from "../lib/domain-labels.ts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { TagInput } from "../components/TagInput.tsx";
import { MAX_TAGS } from "../lib/tags.ts";
import { callOp } from "../lib/api.ts";
import { enqueueOfflineItem, isLikelyNetworkError } from "../lib/offline-queue.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import { BoltIcon, XIcon } from "../components/icons.tsx";
import { ChevronIcon } from "../layout/shell/icons.tsx";
import type { SpaceRow } from "../layout/shell/types.ts";
import {
  buildCaptureBlocks,
  captureIsEmpty,
  prepareCaptureDraft,
  CAPTURE_INBOX_PROP,
  showsCaptureSource,
  CAPTURE_KIND_LABEL,
  type CaptureDraft,
  type CaptureKind,
} from "./capture-blocks.ts";
import { findCaptureInbox, loadCaptureInbox, type InboxCandidate } from "./capture-inbox.ts";
import styles from "./QuickCapture.module.css";

interface Props {
  token: string;
  principalId?: string;
  spaceId: string | null;
  spaces: readonly SpaceRow[];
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
  spaces,
  nodes,
  initial,
  onClose,
  onSaved,
  onQueued,
  onOpenInbox,
}: Props) {
  const [selectedSpaceId, setTargetSpaceId] = useState<string | null>(null);
  const targetSpace = spaces.find(({ id }) => id === selectedSpaceId)
    ?? spaces.find(({ id }) => id === spaceId) ?? spaces[0];
  const targetSpaceId = targetSpace?.id ?? null;
  const [kind, setKind] = useState<CaptureKind>(initial?.kind ?? "note");
  const [text, setText] = useState(initial?.text ?? "");
  const [sourceUrl, setSourceUrl] = useState(initial?.sourceUrl ?? "");
  const [sourceTitle, setSourceTitle] = useState(initial?.sourceTitle ?? "");
  const [tags, setTags] = useState(initial?.tags ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
  const [savedBySpace, setSavedBySpace] = useState<Record<string, { inboxId: string; count: number }>>({});
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textRef.current?.focus();
  }, [kind, savedBySpace, queuedCount]);

  const showSource = showsCaptureSource(kind, initial);
  const draft = prepareCaptureDraft({ kind, text, tags, ...(showSource ? { sourceUrl, sourceTitle } : {}) });
  const localInbox = useMemo(() => targetSpaceId
    ? findCaptureInbox(nodes.filter((node) => node.spaceId === targetSpaceId), targetSpaceId)
    : undefined, [nodes, targetSpaceId]);
  const savedInCurrentSpace = targetSpaceId ? savedBySpace[targetSpaceId] : undefined;
  const notebookId = savedInCurrentSpace?.inboxId ?? localInbox?.id;
  const empty = captureIsEmpty(draft);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!targetSpaceId || empty || saving) return;
    if (draft.tags.length > MAX_TAGS) {
      setError("最多添加 50 个标签");
      return;
    }
    const saveOfflineDraft = () => {
      try {
        enqueueOfflineItem(principalId, {
          kind: "capture",
          spaceId: targetSpaceId,
          preferredInboxId: notebookId ?? null,
          captureKind: kind,
          text: draft.text,
          tags: draft.tags,
          sourceUrl: draft.sourceUrl || undefined,
          sourceTitle: draft.sourceTitle || undefined,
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
      const existingId = notebookId ?? (await loadCaptureInbox(callOp, targetSpaceId, token))?.id;
      let targetId: string;
      let created = false;
      if (existingId) {
        await callOp(
          "node.patchBlocks",
          {
            nodeId: existingId,
            patches: blocks.map((block) => ({ op: "insert", block })),
            ...(draft.tags.length ? { captureTags: draft.tags } : {}),
            rationale: `快速捕获：${CAPTURE_KIND_LABEL[kind]}`,
          },
          token,
        );
        targetId = existingId;
      } else {
        const res = await callOp<{ node: { id: string; title?: string } }>(
          "node.create",
          {
            spaceId: targetSpaceId,
            type: "doc",
            title: CAPTURE_NOTEBOOK_TITLE,
            props: { [CAPTURE_INBOX_PROP]: true },
            tags: draft.tags,
            blocks,
          },
          token,
        );
        targetId = res.node.id;
        created = true;
      }
      onSaved(targetId, created);
      setSavedBySpace((prev) => ({
        ...prev,
        [targetSpaceId]: { inboxId: targetId, count: (prev[targetSpaceId]?.count ?? 0) + 1 },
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
    <ModalShell open onClose={onClose} className={styles.sheet} aria-label="快速捕获" showCloseButton={false}>
      <div className={styles.grab} aria-hidden />
      <header className={styles.header}>
        <span className={styles.badge} aria-hidden>
          <BoltIcon />
        </span>
        <div className={styles.titleGroup}>
          <h2 className={styles.title}>快速捕获</h2>
          {targetSpace ? (
            <div className={styles.destination}>
              {spaces.length > 1 ? (
                <>
                  <span>存入</span>
                  <DropdownMenu trigger={<><span className={styles.spaceName}>{targetSpace.name}</span><ChevronIcon open /></>}
                    triggerProps={{ size: "sm", variant: "secondary", disabled: saving, className: styles.spaceTrigger,
                      "aria-label": `目标空间：${targetSpace.name}`, title: targetSpace.name }}>
                    {spaces.map(({ id, name }) => (
                      <MenuItem key={id} active={id === targetSpaceId} aria-current={id === targetSpaceId || undefined}
                        onClick={() => { setTargetSpaceId(id); setError(null); }}>{name}</MenuItem>
                    ))}
                  </DropdownMenu>
                  <span>· {CAPTURE_NOTEBOOK_TITLE}</span>
                </>
              ) : <span>存入「{targetSpace.name} · {CAPTURE_NOTEBOOK_TITLE}」</span>}
            </div>
          ) : <p className={styles.destination}>暂无可用空间</p>}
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

        {showSource && (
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
              当前离线，已存入本地离线队列（{queuedCount} 条），恢复联网后将自动同步至「{CAPTURE_NOTEBOOK_TITLE}」
            </span>
          </div>
        )}
        {savedInCurrentSpace && !error && (
          <div className={styles.success} role="status" data-testid="quick-capture-success">
            已存入「{CAPTURE_NOTEBOOK_TITLE}」
            {savedInCurrentSpace.count > 1 ? `（本次共 ${savedInCurrentSpace.count} 条）` : ""}
          </div>
        )}

        <DialogFooter className={styles.footer} hint={
          <span className={styles.hint}><kbd>{formatShortcut("Mod+Enter")}</kbd> 保存</span>
        }>
          {notebookId && (
            <Button type="button" variant="secondary" size="sm" data-testid="quick-capture-open-inbox"
              disabled={saving} onClick={() => onOpenInbox(notebookId)}>
              打开{CAPTURE_NOTEBOOK_TITLE} ↗
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>关闭</Button>
          <Button type="submit" variant="primary" size="sm" disabled={empty || saving || !targetSpaceId}>
            {saving ? "保存中…" : `存入${CAPTURE_NOTEBOOK_TITLE}`}
          </Button>
        </DialogFooter>
      </form>
    </ModalShell>
  );
}
