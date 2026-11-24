import { IconButton } from "@syno/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../lib/api.ts";
import {
  formatRelativeTimeZh,
  readPageIcon,
} from "../lib/page-identity.ts";
import { FileDocIcon, TableIcon, TrashIcon, XIcon } from "../components/icons.tsx";
import styles from "./TrashModal.module.css";

export interface TrashNodeItem {
  id: string;
  type: string;
  title: string;
  spaceId: string;
  parentId: string | null;
  props: Record<string, unknown>;
  deletedAt: string;
  updatedAt: string;
}

interface Props {
  token: string;
  spaces?: Record<string, string>;
  nodeTitleById?: Record<string, string>;
  onClose: () => void;
  onRestored: (node: { id: string; title: string; type: string; spaceId: string; parentId: string | null; props: Record<string, unknown>; updatedAt: string }) => void;
  onOpenNode: (nodeId: string) => void;
}

const PAGE_SIZE = 50;

interface ListTrashResponse {
  nodes: TrashNodeItem[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export default function TrashModal({
  token,
  spaces,
  nodeTitleById,
  onClose,
  onRestored,
  onOpenNode,
}: Props) {
  const [query, setQuery] = useState("");
  const [spaceFilter, setSpaceFilter] = useState<string>("all");
  const [items, setItems] = useState<TrashNodeItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [discoveredSpaces, setDiscoveredSpaces] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmPurgeId, setConfirmPurgeId] = useState<string | null>(null);
  const [confirmEmptyAll, setConfirmEmptyAll] = useState(false);
  const [emptying, setEmptying] = useState(false);
  const seqRef = useRef(0);

  const loadTrashPage = useCallback(
    (
      q: string,
      selectedSpace: string,
      offset: number,
      append: boolean,
      opts?: { silent?: boolean; limit?: number },
    ) => {
      const seq = ++seqRef.current;
      const limit = opts?.limit ?? PAGE_SIZE;
      if (append) {
        setLoadingMore(true);
      } else if (!opts?.silent) {
        setLoading(true);
      }
      setError(null);
      return callOp<ListTrashResponse>(
        "node.listTrash",
        {
          ...(selectedSpace !== "all" ? { spaceId: selectedSpace } : {}),
          ...(q.trim() ? { query: q.trim() } : {}),
          limit,
          offset,
        },
        token,
      )
        .then((res) => {
          if (seq !== seqRef.current) return;
          const nextNodes = Array.isArray(res.nodes) ? res.nodes : [];
          const nextTotal = typeof res.total === "number" ? res.total : nextNodes.length;
          const nextHasMore =
            typeof res.hasMore === "boolean"
              ? res.hasMore && (!append || nextNodes.length > 0)
              : offset + nextNodes.length < nextTotal;

          if (append) {
            setItems((prev) => {
              const seen = new Set(prev.map((x) => x.id));
              const merged = [...prev];
              for (const item of nextNodes) {
                if (!seen.has(item.id)) {
                  seen.add(item.id);
                  merged.push(item);
                }
              }
              return merged;
            });
          } else {
            setItems(nextNodes);
          }
          setTotal(nextTotal);
          setHasMore(nextHasMore);

          if (nextNodes.length > 0) {
            setDiscoveredSpaces((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const item of nextNodes) {
                if (item.spaceId && !spaces?.[item.spaceId] && !next[item.spaceId]) {
                  next[item.spaceId] = `空间 ${item.spaceId.slice(0, 6)}`;
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
        })
        .catch((e: unknown) => {
          if (seq !== seqRef.current) return;
          setError(e instanceof Error ? e.message : "加载回收站失败");
        })
        .finally(() => {
          if (seq !== seqRef.current) return;
          if (append) {
            setLoadingMore(false);
          } else if (!opts?.silent) {
            setLoading(false);
          }
        });
    },
    [token, spaces],
  );

  useEffect(() => {
    const timer = window.setTimeout(
      () => {
        void loadTrashPage(query, spaceFilter, 0, false);
      },
      query ? 180 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [query, spaceFilter, loadTrashPage]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const spaceOptions = useMemo(() => {
    const map = new Map<string, string>();
    if (spaces) {
      for (const [id, name] of Object.entries(spaces)) {
        if (id) map.set(id, name || "未命名空间");
      }
    }
    for (const [id, name] of Object.entries(discoveredSpaces)) {
      if (id && !map.has(id)) map.set(id, name);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [spaces, discoveredSpaces]);

  const trashTitleById = useMemo(
    () => new Map(items.map((item) => [item.id, item.title || "无标题"])),
    [items],
  );

  const isFiltered = spaceFilter !== "all" || query.trim().length > 0;

  useEffect(() => {
    if (total === 0 && confirmEmptyAll) {
      setConfirmEmptyAll(false);
    }
  }, [total, confirmEmptyAll]);

  const formatLocationPath = useCallback(
    (item: TrashNodeItem): string => {
      const spaceLabel = spaces?.[item.spaceId] ?? "";
      const parentTitle = item.parentId
        ? (nodeTitleById?.[item.parentId] ?? trashTitleById.get(item.parentId) ?? "")
        : "";
      if (spaceLabel && parentTitle) return `${spaceLabel} / ${parentTitle}`;
      if (spaceLabel) return spaceLabel;
      if (parentTitle) return parentTitle;
      return "";
    },
    [spaces, nodeTitleById, trashTitleById],
  );

  const handleLoadMore = async () => {
    if (loading || loadingMore || emptying || busyId !== null || !hasMore) return;
    await loadTrashPage(query, spaceFilter, items.length, true);
  };

  const handleRestore = async (item: TrashNodeItem, openAfter = false) => {
    if (busyId || emptying) return;
    setBusyId(item.id);
    setError(null);
    setFeedback(null);
    try {
      const res = await callOp<{
        node: {
          id: string;
          title: string;
          type: string;
          spaceId: string;
          parentId: string | null;
          props: Record<string, unknown>;
          updatedAt: string;
        };
        restoredIds: string[];
      }>("node.restore", { nodeId: item.id }, token);
      const restoredSet = new Set(res.restoredIds);
      const nextLoadedCount = Math.max(PAGE_SIZE, items.length);
      setItems((prev) => prev.filter((x) => !restoredSet.has(x.id)));
      setConfirmPurgeId(null);
      setConfirmEmptyAll(false);
      onRestored(res.node);
      if (openAfter) {
        onClose();
        onOpenNode(res.node.id);
        return;
      }
      await loadTrashPage(query, spaceFilter, 0, false, {
        silent: true,
        limit: Math.min(200, nextLoadedCount),
      });
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "还原页面失败");
    } finally {
      setBusyId(null);
    }
  };

  const handlePurge = async (item: TrashNodeItem) => {
    if (busyId || emptying) return;
    setBusyId(item.id);
    setError(null);
    setFeedback(null);
    try {
      const res = await callOp<{ purgedIds: string[] }>(
        "node.purge",
        { nodeId: item.id },
        token,
      );
      const purgedSet = new Set(res.purgedIds);
      const nextLoadedCount = Math.max(PAGE_SIZE, items.length);
      setItems((prev) => prev.filter((x) => !purgedSet.has(x.id)));
      setConfirmPurgeId(null);
      setConfirmEmptyAll(false);
      await loadTrashPage(query, spaceFilter, 0, false, {
        silent: true,
        limit: Math.min(200, nextLoadedCount),
      });
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "彻底删除失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleEmptyAll = async () => {
    if (emptying || busyId || total === 0) return;
    setEmptying(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await callOp<{
        purgedCount: number;
        purgedIds: string[];
        skippedCount: number;
      }>(
        "node.emptyTrash",
        {
          ...(spaceFilter !== "all" ? { spaceId: spaceFilter } : {}),
          ...(query.trim() ? { query: query.trim() } : {}),
        },
        token,
      );
      setConfirmEmptyAll(false);
      setConfirmPurgeId(null);
      if (res.skippedCount > 0 && res.purgedCount > 0) {
        setFeedback(`已永久清空 ${res.purgedCount} 项，另有 ${res.skippedCount} 项仅具只读权限已跳过。`);
      } else if (res.skippedCount > 0 && res.purgedCount === 0) {
        setFeedback(`当前 ${res.skippedCount} 项仅具只读权限，未能清空。`);
      } else if (res.purgedCount > 0) {
        setFeedback(`已永久清空 ${res.purgedCount} 项。`);
      }
      await loadTrashPage(query, spaceFilter, 0, false);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "清空回收站失败");
    } finally {
      setEmptying(false);
    }
  };

  const emptyBtnLabel = isFiltered
    ? `清空筛选结果 (${total})`
    : total > 0
      ? `清空回收站 (${total})`
      : "清空回收站";

  return (
    <div
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label="回收站"
      data-testid="trash-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.modal}>
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <TrashIcon size={16} className={styles.headerIcon} />
            <h2 className={styles.title}>回收站</h2>
            {!loading && (
              <span className={styles.count} data-testid="trash-total-count">
                共 {total} 项
              </span>
            )}
          </div>
          <IconButton
            type="button"
            onClick={onClose}
            aria-label="关闭回收站"
          >
            <XIcon size={16} />
          </IconButton>
        </div>

        <div className={styles.searchBar}>
          <input
            id="trash-search-input"
            name="trashQuery"
            type="search"
            className={styles.searchInput}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setFeedback(null);
            }}
            placeholder="按标题搜索已删除页面…"
            aria-label="搜索回收站"
            data-testid="trash-search-input"
            autoFocus
          />
        </div>

        {spaceOptions.length > 1 && (
          <div className={styles.filterBar} role="tablist" aria-label="按空间筛选" data-testid="trash-space-filter">
            <button
              type="button"
              role="tab"
              aria-selected={spaceFilter === "all"}
              className={styles.filterChip}
              data-active={spaceFilter === "all" ? "true" : undefined}
              data-testid="trash-space-all"
              onClick={() => {
                setSpaceFilter("all");
                setConfirmPurgeId(null);
                setConfirmEmptyAll(false);
                setFeedback(null);
              }}
            >
              全部空间
            </button>
            {spaceOptions.map((sp) => (
              <button
                key={sp.id}
                type="button"
                role="tab"
                aria-selected={spaceFilter === sp.id}
                className={styles.filterChip}
                data-active={spaceFilter === sp.id ? "true" : undefined}
                data-testid={`trash-space-${sp.id}`}
                onClick={() => {
                  setSpaceFilter(sp.id);
                  setConfirmPurgeId(null);
                  setConfirmEmptyAll(false);
                  setFeedback(null);
                }}
              >
                {sp.name}
              </button>
            ))}
          </div>
        )}

        {error && (
          <div className={styles.error} role="alert">
            {error}
          </div>
        )}

        {feedback && !error && (
          <div className={styles.feedback} role="status" data-testid="trash-feedback">
            {feedback}
          </div>
        )}

        <div className={styles.listWrap}>
          {loading ? (
            <p className={styles.empty}>正在加载回收站…</p>
          ) : items.length === 0 ? (
            <p className={styles.empty} data-testid="trash-empty">
              {isFiltered ? "没有匹配的已删除页面" : "回收站为空"}
            </p>
          ) : (
            <>
              <ul className={styles.list} data-testid="trash-list">
                {items.map((item) => {
                  const icon = readPageIcon(item.props);
                  const confirming = confirmPurgeId === item.id;
                  const isBusy = busyId === item.id || emptying;
                  const locationPath = formatLocationPath(item);
                  return (
                    <li
                      key={item.id}
                      className={styles.row}
                      data-trash-node-id={item.id}
                    >
                      <span className={styles.rowIcon} aria-hidden>
                        {icon ? (
                          icon
                        ) : item.type === "collection" ? (
                          <TableIcon size={16} />
                        ) : (
                          <FileDocIcon size={16} />
                        )}
                      </span>
                      <div className={styles.rowMeta}>
                        <span className={styles.rowTitle}>{item.title || "无标题"}</span>
                        <div className={styles.rowSub}>
                          {locationPath && (
                            <>
                              <span className={styles.rowPath} title={locationPath} data-testid="trash-item-path">
                                {locationPath}
                              </span>
                              <span className={styles.rowDot} aria-hidden>·</span>
                            </>
                          )}
                          <span className={styles.rowTime}>
                            删除于 {formatRelativeTimeZh(item.deletedAt) || item.deletedAt.slice(0, 10)}
                          </span>
                        </div>
                      </div>
                      <div className={styles.rowActions}>
                        {confirming ? (
                          <>
                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.dangerConfirmBtn}`}
                              disabled={isBusy}
                              data-testid="trash-purge-confirm"
                              onClick={() => void handlePurge(item)}
                            >
                              {busyId === item.id ? "删除中…" : "确认删除"}
                            </button>
                            <button
                              type="button"
                              className={styles.actionBtn}
                              disabled={isBusy}
                              onClick={() => setConfirmPurgeId(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={styles.actionBtn}
                              disabled={isBusy}
                              data-testid="trash-restore-btn"
                              onClick={() => void handleRestore(item, false)}
                              title="还原到侧栏页面树"
                            >
                              还原
                            </button>
                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.dangerBtn}`}
                              disabled={isBusy}
                              data-testid="trash-purge-btn"
                              onClick={() => {
                                setConfirmEmptyAll(false);
                                setConfirmPurgeId(item.id);
                              }}
                              title="永久删除（不可恢复）"
                            >
                              彻底删除
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              {hasMore && (
                <div className={styles.loadMoreWrap}>
                  <button
                    type="button"
                    className={styles.loadMoreBtn}
                    disabled={loadingMore || emptying || busyId !== null}
                    data-testid="trash-load-more-btn"
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore
                      ? "加载中…"
                      : `加载更多（已加载 ${items.length} / 共 ${total} 项）`}
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        <div className={styles.footer}>
          {confirmEmptyAll ? (
            <div className={styles.emptyConfirmBar} data-testid="trash-empty-confirm-bar">
              <span className={styles.emptyConfirmText}>
                {isFiltered
                  ? `确定永久清空当前筛选结果（共 ${total} 项）吗？此操作不可恢复。`
                  : `确定永久清空回收站全部 ${total} 项吗？此操作不可恢复。`}
              </span>
              <div className={styles.emptyConfirmActions}>
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.dangerConfirmBtn}`}
                  disabled={emptying || total === 0}
                  data-testid="trash-empty-confirm-btn"
                  onClick={() => void handleEmptyAll()}
                >
                  {emptying ? "清空中…" : "确认清空"}
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={emptying}
                  data-testid="trash-empty-cancel-btn"
                  onClick={() => setConfirmEmptyAll(false)}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <>
              <span className={styles.footerHint}>回收站中的页面可随时还原；彻底删除后将无法找回。</span>
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.dangerBtn} ${styles.emptyTrashBtn}`}
                disabled={loading || total === 0 || busyId !== null || emptying}
                data-testid="trash-empty-all-btn"
                onClick={() => {
                  setConfirmPurgeId(null);
                  setConfirmEmptyAll(true);
                }}
              >
                {emptyBtnLabel}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
