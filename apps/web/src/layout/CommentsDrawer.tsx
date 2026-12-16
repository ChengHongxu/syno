import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { EmptyState, Button, IconButton } from "@syno/ui";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { callOp } from "../lib/api.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import { CommentIcon, XIcon } from "../components/icons.tsx";
import { getOpQuery, type QuerySnapshot } from "../state/queryStore.ts";
import styles from "./CommentsDrawer.module.css";
import { DocumentPanel } from "./DocumentPanel.tsx";

export interface CommentItem {
  id: string;
  nodeId: string;
  parentId: string | null;
  blockId: string | null;
  quote: string | null;
  authorId: string;
  authorName: string;
  body: string;
  status: "open" | "resolved";
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PendingInlineComment {
  nodeId: string;
  quote: string;
  blockId: string | null;
  applyMark: (commentId: string) => void;
}

export interface CommentsDrawerProps {
  narrow: boolean;
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
  activeCommentId: string | null;
  pendingInline: PendingInlineComment | null;
  onSelectComment: (commentId: string | null, blockId: string | null) => void;
  onCancelPendingInline: () => void;
  onInlineCommentCreated: (commentId: string) => void;
  onCommentDeleted: (commentId: string) => void;
  onDispatchComment: (instruction: string) => void;
  onOpenCountChange?: (count: number) => void;
  onClose: () => void;
  embedded?: boolean;
  active?: boolean;
}

type FilterTab = "open" | "resolved" | "all";
type CommentList = { comments: CommentItem[] };
const emptyComments: CommentItem[] = [];
const idleSnapshot = { loading: false };
const idleSubscribe = () => () => {};
const getIdleSnapshot = () => idleSnapshot;

/**
 * 右侧评论抽屉（N6-B，按需懒加载）：
 * 支持行内选区锚定评论、页面级评论、线程回复、解决/重新打开、软删。
 */
export default function CommentsDrawer({
  narrow,
  token,
  nodeId,
  nodeTitle,
  activeCommentId,
  pendingInline,
  onSelectComment,
  onCancelPendingInline,
  onInlineCommentCreated,
  onCommentDeleted,
  onOpenCountChange,
  onDispatchComment,
  onClose,
  embedded = false,
  active = true,
}: CommentsDrawerProps) {
  const [filter, setFilter] = useState<FilterTab>("open");
  const query = nodeId ? getOpQuery<CommentList>("comment.list", { nodeId, status: "all" }, token) : undefined;
  const { data, error: readError } = useSyncExternalStore<QuerySnapshot<CommentList>>(
    query?.subscribe ?? idleSubscribe, query?.getSnapshot ?? getIdleSnapshot,
  );
  const comments = data?.comments ?? emptyComments;
  const [writeError, setError] = useState<string | null>(null);
  const error = writeError ?? (readError instanceof Error ? readError.message : readError ? "加载评论失败" : null);
  const [inlineDraft, setInlineDraft] = useState("");
  const [pageDraft, setPageDraft] = useState("");
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const inlineInputRef = useRef<HTMLTextAreaElement>(null);

  function updateComments(update: (current: CommentItem[]) => CommentItem[]) {
    query?.updateData((current) => ({ comments: update(current?.comments ?? emptyComments) }));
  }

  function addComment(comment: CommentItem) {
    updateComments((current) => current.some(({ id }) => id === comment.id) ? current : [...current, comment]);
  }

  useEffect(() => {
    if (pendingInline && pendingInline.nodeId === nodeId) {
      setInlineDraft("");
    }
  }, [pendingInline, nodeId]);

  // 有新的行内评论草稿时自动聚焦输入框
  useEffect(() => {
    if (active && pendingInline && pendingInline.nodeId === nodeId) {
      const frame = window.requestAnimationFrame(() => {
        inlineInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [active, pendingInline, nodeId]);

  const threads = useMemo(() => {
    const roots: CommentItem[] = [];
    const byParent = new Map<string, CommentItem[]>();
    for (const c of comments) {
      if (c.parentId === null) {
        roots.push(c);
      } else {
        const list = byParent.get(c.parentId) ?? [];
        list.push(c);
        byParent.set(c.parentId, list);
      }
    }
    // 最新评论优先显示在上方，线程内回复按时间正序
    roots.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return roots.map((root) => ({
      root,
      replies: byParent.get(root.id) ?? [],
    }));
  }, [comments]);

  const counts = useMemo(() => {
    let open = 0;
    let resolved = 0;
    for (const t of threads) {
      if (t.root.status === "resolved") resolved += 1;
      else open += 1;
    }
    return { open, resolved, all: threads.length };
  }, [threads]);

  useEffect(() => {
    onOpenCountChange?.(counts.open);
  }, [counts.open, onOpenCountChange]);

  // 选中了某个已解决评论时，自动切到对应视图以免看不到
  useEffect(() => {
    if (!activeCommentId) return;
    const hit = threads.find((t) => t.root.id === activeCommentId);
    if (hit && hit.root.status === "resolved" && filter === "open") {
      setFilter("all");
    }
  }, [activeCommentId, threads, filter]);

  const visibleThreads = useMemo(() => {
    if (filter === "all") return threads;
    return threads.filter((t) => t.root.status === filter);
  }, [threads, filter]);

  const submitInlineComment = async () => {
    if (!nodeId || !pendingInline || pendingInline.nodeId !== nodeId) return;
    const body = inlineDraft.trim();
    if (!body || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await callOp<{ comment: CommentItem }>(
        "comment.create",
        {
          nodeId,
          body,
          blockId: pendingInline.blockId ?? undefined,
          quote: pendingInline.quote || undefined,
        },
        token,
      );
      pendingInline.applyMark(res.comment.id);
      addComment(res.comment);
      setInlineDraft("");
      setFilter("open");
      onInlineCommentCreated(res.comment.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "发送评论失败");
    } finally {
      setSubmitting(false);
    }
  };

  const submitPageComment = async () => {
    if (!nodeId) return;
    const body = pageDraft.trim();
    if (!body || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await callOp<{ comment: CommentItem }>(
        "comment.create",
        { nodeId, body },
        token,
      );
      addComment(res.comment);
      setPageDraft("");
      if (filter === "resolved") setFilter("open");
    } catch (err) {
      setError(err instanceof Error ? err.message : "发表评论失败");
    } finally {
      setSubmitting(false);
    }
  };

  const submitReply = async (rootId: string) => {
    if (!nodeId) return;
    const body = (replyDrafts[rootId] ?? "").trim();
    if (!body || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await callOp<{ comment: CommentItem }>(
        "comment.create",
        { nodeId, parentId: rootId, body },
        token,
      );
      addComment(res.comment);
      setReplyDrafts((prev) => ({ ...prev, [rootId]: "" }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "回复失败");
    } finally {
      setSubmitting(false);
    }
  };

  const toggleResolve = async (root: CommentItem) => {
    if (!nodeId) return;
    setError(null);
    const nextResolved = root.status !== "resolved";
    try {
      const res = await callOp<{ comment: CommentItem }>(
        "comment.resolve",
        { nodeId, commentId: root.id, resolved: nextResolved },
        token,
      );
      updateComments((prev) =>
        prev.map((c) => (c.id === root.id ? res.comment : c)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新评论状态失败");
    }
  };

  const deleteComment = async (commentId: string, isRoot: boolean) => {
    if (!nodeId) return;
    setError(null);
    try {
      await callOp("comment.delete", { nodeId, commentId }, token);
      updateComments((prev) =>
        prev.filter((c) => c.id !== commentId && c.parentId !== commentId),
      );
      if (isRoot) {
        onCommentDeleted(commentId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除评论失败");
    }
  };

  const actionThread = visibleThreads.find(({ root }) => root.id === activeCommentId)?.root.id ?? visibleThreads[0]?.root.id;
  const [replyTarget, setReplyTarget] = useState("");
  const hasPending = Boolean(pendingInline && pendingInline.nodeId === nodeId);

  const content = (
    <>
      {!embedded && <div className={styles.header}>
        <div className={styles.titleRow}>
          <CommentIcon size={16} />
          <span>评论</span>
          <span className={styles.countPill}>{counts.open}</span>
        </div>
        <IconButton
          type="button"
          onClick={onClose}
          title="关闭评论面板"
          aria-label="关闭评论面板"
        >
          <XIcon size={16} />
        </IconButton>
      </div>}

      <div className={styles.tabs} role="tablist" aria-label="评论筛选">
        {(
          [
            { id: "open", label: `未解决 (${counts.open})` },
            { id: "resolved", label: `已解决 (${counts.resolved})` },
            { id: "all", label: `全部 (${counts.all})` },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={filter === t.id}
            className={styles.tab}
            data-testid={`comments-tab-${t.id}`}
            onClick={() => setFilter(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className={styles.body}>
        {error && (
          <div className={styles.errMsg} role="alert">
            {error}
          </div>
        )}

        {hasPending && pendingInline && (
          <div
            className={styles.inlineComposer}
            data-testid="inline-comment-composer"
          >
            <div className={styles.composerHeading}>添加行内评论</div>
            {pendingInline.quote && (
              <div className={styles.quoteBox}>“{pendingInline.quote}”</div>
            )}
            <textarea
              ref={inlineInputRef}
              className={styles.textarea}
              data-testid="inline-comment-input"
              value={inlineDraft}
              onChange={(e) => setInlineDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void submitInlineComment();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  onCancelPendingInline();
                }
              }}
              placeholder="针对选中文字写下评论…"
              aria-label="行内评论内容"
            />
            <div className={styles.composerActions}>
              <button
                type="button"
                className={styles.btnGhost}
                disabled={!inlineDraft.trim()}
                onClick={() => onDispatchComment(inlineDraft.trim())}
              >
                转为 Agent 任务
              </button>
              <button
                type="button"
                className={styles.btnGhost}
                onClick={onCancelPendingInline}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.btnGhost}
                data-testid="inline-comment-submit"
                disabled={submitting || !inlineDraft.trim()}
                onClick={() => void submitInlineComment()}
              >
                发送
              </button>
            </div>
          </div>
        )}

        {!nodeId ? (
          <EmptyState>请先打开一篇文档。</EmptyState>
        ) : !data && !readError ? (
          <LoadingSkeleton label="正在加载评论…" />
        ) : visibleThreads.length === 0 ? (
          <EmptyState>
            {filter === "open"
              ? `「${nodeTitle || "当前页面"}」暂无未解决评论。选中正文文字点「评论」，或在下方发表页面评论。`
              : filter === "resolved"
                ? "还没有已解决的评论线程。"
                : "还没有任何评论。"}
          </EmptyState>
        ) : (
          <div className={styles.threadList} data-testid="comments-list">
            {visibleThreads.map(({ root, replies }) => {
              const isResolved = root.status === "resolved";
              const isActive = root.id === activeCommentId;
              const isPageLevel = !root.quote && !root.blockId;
              const replyVal = replyDrafts[root.id] ?? "";
              const deleteTarget = replies.find(reply => reply.id === replyTarget)?.id ?? root.id;
              return (
                <article
                  key={root.id}
                  className={styles.thread}
                  data-testid="comment-thread"
                  data-comment-id={root.id}
                  data-status={root.status}
                  tabIndex={actionThread === root.id ? 0 : -1}
                  aria-label={`${root.authorName} 的评论`}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    const sibling = event.key === "ArrowDown" ? event.currentTarget.nextElementSibling
                      : event.key === "ArrowUp" ? event.currentTarget.previousElementSibling : null;
                    if (sibling instanceof HTMLElement) {
                      event.preventDefault();
                      sibling.focus();
                      sibling.click();
                    }
                  }}
                  data-active={isActive ? "true" : undefined}
                  onClick={() => onSelectComment(root.id, root.blockId)}
                >
                  <div className={styles.threadHead}>
                    <div className={styles.authorRow}>
                      <span className={styles.avatar} aria-hidden>
                        {(root.authorName || "?").slice(0, 1)}
                      </span>
                      <div className={styles.authorMeta}>
                        <span className={styles.authorName}>{root.authorName}</span>
                        <span className={styles.timeText}>
                          {formatRelativeTimeZh(root.createdAt)}
                        </span>
                      </div>
                    </div>
                    <div className={styles.badges}>
                      {isPageLevel && <span className={styles.badge}>页面评论</span>}
                      {isResolved && (
                        <span className={`${styles.badge} ${styles.badgeResolved}`}>
                          已解决
                        </span>
                      )}
                    </div>
                  </div>

                  {root.quote && (
                    <div className={styles.quoteBox}>“{root.quote}”</div>
                  )}

                  <p className={styles.commentBody}>{root.body}</p>

                  {actionThread === root.id && !hasPending && <div
                    className={styles.threadActions}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className={styles.miniBtn}
                      data-testid="comment-resolve-btn"
                      onClick={() => void toggleResolve(root)}
                    >
                      {isResolved ? "重新打开" : "解决"}
                    </button>
                    {replies.length > 0 && (
                      <select aria-label="删除对象" value={deleteTarget} onChange={event => setReplyTarget(event.target.value)}>
                        <option value={root.id}>此线程</option>
                        {replies.map(reply => <option key={reply.id} value={reply.id}>{reply.authorName} · {reply.body}</option>)}
                      </select>
                    )}
                    <button
                      type="button"
                      className={`${styles.miniBtn} ${styles.miniDanger}`}
                      data-testid="comment-delete-btn"
                      onClick={() => void deleteComment(deleteTarget, deleteTarget === root.id)}
                    >
                      {deleteTarget === root.id ? "删除线程" : "删除回复"}
                    </button>
                  </div>}

                  {replies.length > 0 && (
                    <div
                      className={styles.replies}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {replies.map((rep) => (
                        <div
                          key={rep.id}
                          className={styles.replyItem}
                          data-testid="comment-reply-item"
                        >
                          <div className={styles.replyHead}>
                            <span className={styles.replyWho}>
                              {rep.authorName} ·{" "}
                              <span className={styles.timeText}>
                                {formatRelativeTimeZh(rep.createdAt)}
                              </span>
                            </span>

                          </div>
                          <p className={styles.commentBody}>{rep.body}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  {actionThread === root.id && !hasPending && <form
                    className={styles.replyForm}
                    onClick={(e) => e.stopPropagation()}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitReply(root.id);
                    }}
                  >
                    <input
                      type="text"
                      className={styles.replyInput}
                      data-testid="comment-reply-input"
                      value={replyVal}
                      onChange={(e) =>
                        setReplyDrafts((prev) => ({ ...prev, [root.id]: e.target.value }))
                      }
                      placeholder="回复评论…"
                      aria-label="回复评论"
                    />
                    <button
                      type="submit"
                      className={styles.replySubmit}
                      data-testid="comment-reply-submit"
                      disabled={submitting || !replyVal.trim()}
                    >
                      回复
                    </button>
                  </form>}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {nodeId && !hasPending && (
        <div className={styles.footer} data-testid="page-comment-composer">
          <textarea
            className={styles.textarea}
            data-testid="page-comment-input"
            value={pageDraft}
            onChange={(e) => setPageDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void submitPageComment();
              }
            }}
            placeholder="发表页面评论…"
            aria-label="页面评论内容"
          />
          <div className={styles.footerRow}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!pageDraft.trim()}
              onClick={() => onDispatchComment(pageDraft.trim())}
            >
              转为 Agent 任务
            </Button>
            <Button
              type="button"
              variant="primary"
              data-testid="page-comment-submit"
              title={`发送评论 (${formatShortcut("Mod+Enter")})`}
              disabled={submitting || !pageDraft.trim()}
              onClick={() => void submitPageComment()}
            >
              发表评论
            </Button>
          </div>
        </div>
      )}
    </>
  );

  if (embedded) return (
    <div className={styles.panel} style={{ border: 0, flex: 1, minHeight: 0 }} data-testid="comments-drawer">
      {content}
    </div>
  );

  return (
    <DocumentPanel narrow={narrow} onClose={onClose} className={styles.panel} aria-label="评论面板" data-testid="comments-drawer">
      {content}
    </DocumentPanel>
  );
}
