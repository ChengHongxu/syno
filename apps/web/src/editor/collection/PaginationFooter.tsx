import styles from "./PaginationFooter.module.css";

/**
 * 集合视图统一游标分页页脚：显示「已加载 X / 共 Y 条 · 加载更多」。
 * 当所有数据均已加载且总条数为 0 时自动隐藏；有更多页或已分页时展示加载进度与触发按钮。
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
  if (total <= 0 && !hasMore) return null;
  const effectiveTotal = Math.max(total, loaded);
  return (
    <div className={styles.footer} data-testid="collection-pagination-footer">
      <span className={styles.summary}>
        已加载 {loaded} / 共 {effectiveTotal} 条
      </span>
      {hasMore && (
        <>
          <span className={styles.sep} aria-hidden="true">·</span>
          <button
            type="button"
            className={styles.loadMoreBtn}
            disabled={loadingMore}
            data-testid="collection-load-more"
            onClick={onLoadMore}
          >
            {loadingMore ? "加载中…" : "加载更多"}
          </button>
        </>
      )}
    </div>
  );
}
