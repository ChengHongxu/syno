import styles from "./PaginationFooter.module.css";

/**
 * 集合视图统一游标分页页脚：显示「已加载 X / 共 Y 条 · 加载更多」。
 * 仅在还有下一页时显示。
 */
export function PaginationFooter({
  loaded,
  total,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  loaded: number;
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  if (!hasMore) return null;
  return (
    <div className={styles.footer} data-testid="collection-pagination-footer" aria-busy={loadingMore}>
      <span>已加载 {loaded} / 共 {Math.max(total, loaded)} 条</span>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        className={styles.loadMoreBtn}
        disabled={loadingMore}
        data-testid="collection-load-more"
        onClick={onLoadMore}
      >
        {loadingMore ? "加载中…" : "加载更多"}
      </button>
    </div>
  );
}
