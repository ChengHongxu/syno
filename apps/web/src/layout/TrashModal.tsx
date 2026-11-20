import { IconButton } from "@syno/ui";
import { useCallback, useEffect, useRef, useState } from "react";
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
  onClose: () => void;
  onRestored: (node: { id: string; title: string; type: string; spaceId: string; parentId: string | null; props: Record<string, unknown>; updatedAt: string }) => void;
  onOpenNode: (nodeId: string) => void;
}

export default function TrashModal({ token, onClose, onRestored, onOpenNode }: Props) {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<TrashNodeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmPurgeId, setConfirmPurgeId] = useState<string | null>(null);
  const seqRef = useRef(0);

  const loadTrash = useCallback(
    (q: string) => {
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      callOp<{ nodes: TrashNodeItem[] }>(
        "node.listTrash",
        { query: q.trim() || undefined, limit: 100 },
        token,
      )
        .then((res) => {
          if (seq !== seqRef.current) return;
          setItems(res.nodes);
        })
        .catch((e: unknown) => {
          if (seq !== seqRef.current) return;
          setError(e instanceof Error ? e.message : "加载回收站失败");
        })
        .finally(() => {
          if (seq === seqRef.current) setLoading(false);
        });
    },
    [token],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => loadTrash(query), query ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [query, loadTrash]);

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

  const handleRestore = async (item: TrashNodeItem, openAfter = false) => {
    if (busyId) return;
    setBusyId(item.id);
    setError(null);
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
      setItems((prev) => prev.filter((x) => !restoredSet.has(x.id)));
      setConfirmPurgeId(null);
      onRestored(res.node);
      if (openAfter) {
        onClose();
        onOpenNode(res.node.id);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "还原页面失败");
    } finally {
      setBusyId(null);
    }
  };

  const handlePurge = async (item: TrashNodeItem) => {
    if (busyId) return;
    setBusyId(item.id);
    setError(null);
    try {
      const res = await callOp<{ purgedIds: string[] }>(
        "node.purge",
        { nodeId: item.id },
        token,
      );
      const purgedSet = new Set(res.purgedIds);
      setItems((prev) => prev.filter((x) => !purgedSet.has(x.id)));
      setConfirmPurgeId(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "彻底删除失败");
    } finally {
      setBusyId(null);
    }
  };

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
            {!loading && <span className={styles.count}>{items.length}</span>}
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
            type="search"
            className={styles.searchInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="按标题搜索已删除页面…"
            aria-label="搜索回收站"
            data-testid="trash-search-input"
            autoFocus
          />
        </div>

        {error && (
          <div className={styles.error} role="alert">
            {error}
          </div>
        )}

        <div className={styles.listWrap}>
          {loading ? (
            <p className={styles.empty}>正在加载回收站…</p>
          ) : items.length === 0 ? (
            <p className={styles.empty} data-testid="trash-empty">
              {query.trim() ? "没有匹配的已删除页面" : "回收站为空"}
            </p>
          ) : (
            <ul className={styles.list} data-testid="trash-list">
              {items.map((item) => {
                const icon = readPageIcon(item.props);
                const confirming = confirmPurgeId === item.id;
                const isBusy = busyId === item.id;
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
                      <span className={styles.rowTime}>
                        删除于 {formatRelativeTimeZh(item.deletedAt) || item.deletedAt.slice(0, 10)}
                      </span>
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
                            {isBusy ? "删除中…" : "确认删除"}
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
                            onClick={() => setConfirmPurgeId(item.id)}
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
          )}
        </div>

        <div className={styles.footer}>
          <span>回收站中的页面可随时还原；彻底删除后将无法找回。</span>
        </div>
      </div>
    </div>
  );
}
