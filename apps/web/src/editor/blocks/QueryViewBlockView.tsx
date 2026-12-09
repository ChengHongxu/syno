/**
 * 跨库实时查询视图块（queryView）前端渲染器。
 *
 * 调用 `node.query` 实时检索跨空间文档/数据库/记录，
 * 支持「表格 / 列表 / 卡片」三视图切换、内联筛选与排序，点击直接打开目标页面。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NodeViewProps } from "@tiptap/react";
import type { QueryViewLayout } from "@syno/editor";
import { callOp } from "../../lib/api.ts";
import { formatRelativeTimeZh, readPageIcon } from "../../lib/page-identity.ts";
import { getInlineDbContext, subscribeInlineDbContext } from "./inlineDatabaseRuntime.ts";
import styles from "./QueryViewBlockView.module.css";

interface QueryConfig {
  scope?: "all" | "current";
  types?: string[];
  reviewStates?: string[];
  tag?: string;
  text?: string;
  sortBy?: "updatedAt" | "createdAt" | "title";
  sortDir?: "asc" | "desc";
  limit?: number;
}

interface QueryNodeItem {
  id: string;
  title?: string;
  type?: string;
  spaceId?: string;
  space_id?: string;
  reviewState?: string;
  review_state?: string;
  props?: Record<string, unknown>;
  updatedAt?: string;
  updated_at?: string;
  createdAt?: string;
  created_at?: string;
}

interface NodeQueryResponse {
  items: QueryNodeItem[];
  total?: number;
  nextCursor?: string | null;
}

const LAYOUT_LABELS: Record<QueryViewLayout, string> = {
  table: "表格",
  list: "列表",
  cards: "卡片",
};

const TYPE_LABELS: Record<string, string> = {
  doc: "文档",
  collection: "数据库",
  record: "记录",
};

const REVIEW_LABELS: Record<string, string> = {
  draft: "草稿",
  reviewed: "已审阅",
  verified: "已验证",
  stale: "已过期",
};

function normalizeSortBy(raw: unknown): "updatedAt" | "createdAt" | "title" {
  if (raw === "createdAt" || raw === "created_at") return "createdAt";
  if (raw === "title") return "title";
  return "updatedAt";
}

function parseQueryConfig(raw: unknown): QueryConfig {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as QueryConfig & { sortBy?: unknown };
      return {
        ...rec,
        ...(rec.sortBy !== undefined ? { sortBy: normalizeSortBy(rec.sortBy) } : {}),
      };
    }
  } catch {
    // 忽略损坏配置，回退默认查询
  }
  return {};
}

function extractItemTags(props: Record<string, unknown> | undefined): string[] {
  if (!props) return [];
  const raw = props["tags"];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 4);
  }
  return [];
}

export default function QueryViewBlockView({
  node,
  updateAttributes,
  deleteNode,
  selected,
  editor,
}: NodeViewProps) {
  const titleAttr = typeof node.attrs["title"] === "string" ? node.attrs["title"] : "跨库查询视图";
  const rawLayout = node.attrs["layout"];
  const layout: QueryViewLayout =
    rawLayout === "list" || rawLayout === "cards" ? rawLayout : "table";
  const configJson =
    typeof node.attrs["queryConfigJson"] === "string" ? node.attrs["queryConfigJson"] : "{}";

  const config = useMemo(() => parseQueryConfig(configJson), [configJson]);
  const [ctx, setCtx] = useState(() => getInlineDbContext(editor));
  const [draftTitle, setDraftTitle] = useState(titleAttr);
  const [showFilters, setShowFilters] = useState(true);
  const [items, setItems] = useState<QueryNodeItem[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    setDraftTitle(titleAttr);
  }, [titleAttr]);

  useEffect(() => {
    setCtx(getInlineDbContext(editor));
    return subscribeInlineDbContext(() => {
      setCtx(getInlineDbContext(editor));
    });
  }, [editor]);

  const updateConfig = useCallback(
    (patch: Partial<QueryConfig>) => {
      const next: QueryConfig = { ...config, ...patch };
      updateAttributes({ queryConfigJson: JSON.stringify(next) });
    },
    [config, updateAttributes],
  );

  const buildPayload = useCallback(
    (cursor?: string | null) => {
      const payload: Record<string, unknown> = {
        limit: config.limit ?? 30,
        sortBy: normalizeSortBy(config.sortBy),
        sortDir: config.sortDir ?? "desc",
      };
      if (config.scope === "current" && ctx.spaceId) {
        payload["spaceIds"] = [ctx.spaceId];
      }
      if (config.types && config.types.length > 0) {
        payload["types"] = config.types;
      }
      if (config.reviewStates && config.reviewStates.length > 0) {
        payload["reviewStates"] = config.reviewStates;
      }
      if (config.tag?.trim()) {
        payload["tag"] = config.tag.trim();
      }
      if (config.text?.trim()) {
        payload["text"] = config.text.trim();
      }
      if (cursor) {
        payload["cursor"] = cursor;
      }
      return payload;
    },
    [config, ctx.spaceId],
  );

  useEffect(() => {
    if (!ctx.token) return;
    const mine = ++seqRef.current;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      callOp<NodeQueryResponse>("node.query", buildPayload(), ctx.token)
        .then((res) => {
          if (mine !== seqRef.current) return;
          const list = Array.isArray(res.items) ? res.items : [];
          setItems(list);
          setTotal(typeof res.total === "number" ? res.total : list.length);
          setNextCursor(res.nextCursor ?? null);
        })
        .catch((err: unknown) => {
          if (mine !== seqRef.current) return;
          setError(err instanceof Error ? err.message : "查询失败");
        })
        .finally(() => {
          if (mine === seqRef.current) setLoading(false);
        });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [ctx.token, buildPayload, refreshTick]);

  const handleLoadMore = async () => {
    if (!ctx.token || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await callOp<NodeQueryResponse>("node.query", buildPayload(nextCursor), ctx.token);
      const more = Array.isArray(res.items) ? res.items : [];
      setItems((prev) => [...prev, ...more]);
      if (typeof res.total === "number") setTotal(res.total);
      setNextCursor(res.nextCursor ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载更多失败");
    } finally {
      setLoadingMore(false);
    }
  };

  const openItem = (id: string) => {
    ctx.onNavigateNode?.(id);
  };

  const selectedType = config.types?.[0] ?? "";
  const selectedReview = config.reviewStates?.[0] ?? "";
  const editable = editor.isEditable;

  return (
    <div
      className={styles.card}
      data-testid="query-view-card"
      data-selected={selected ? "true" : undefined}
      data-block-interactive="true"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className={styles.header}>
        <div className={styles.titleArea}>
          <span className={styles.badge}>跨库查询</span>
          <input
            type="text"
            className={styles.titleInput}
            value={draftTitle}
            disabled={!editable}
            onChange={(e) => setDraftTitle(e.target.value)}
            onBlur={() => {
              const trimmed = draftTitle.trim() || "跨库查询视图";
              if (trimmed !== titleAttr) updateAttributes({ title: trimmed });
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            aria-label="查询视图标题"
          />
          <span className={styles.countPill}>{loading ? "查询中…" : `共 ${total} 条`}</span>
        </div>

        <div className={styles.controls}>
          <div className={styles.segmented} role="radiogroup" aria-label="视图布局">
            {(["table", "list", "cards"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={layout === mode}
                className={styles.segBtn}
                data-active={layout === mode ? "true" : undefined}
                onClick={() => updateAttributes({ layout: mode })}
              >
                {LAYOUT_LABELS[mode]}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={styles.toolBtn}
            data-active={showFilters ? "true" : undefined}
            onClick={() => setShowFilters((v) => !v)}
          >
            筛选
          </button>
          <button
            type="button"
            className={styles.toolBtn}
            onClick={() => setRefreshTick((n) => n + 1)}
            disabled={loading}
          >
            刷新
          </button>
          {editable && (
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.dangerBtn}`}
              onClick={() => deleteNode()}
            >
              删除
            </button>
          )}
        </div>
      </div>

      {showFilters && (
        <div className={styles.filterBar} onKeyDown={(e) => e.stopPropagation()}>
          <select
            className={styles.filterSelect}
            aria-label="查询空间范围"
            value={config.scope ?? "all"}
            disabled={!editable}
            onChange={(e) => updateConfig({ scope: e.target.value as "all" | "current" })}
          >
            <option value="all">全部空间</option>
            <option value="current">仅当前空间</option>
          </select>

          <select
            className={styles.filterSelect}
            aria-label="节点类型筛选"
            value={selectedType}
            disabled={!editable}
            onChange={(e) => updateConfig({ types: e.target.value ? [e.target.value] : [] })}
          >
            <option value="">全部类型</option>
            <option value="doc">文档</option>
            <option value="collection">数据库</option>
            <option value="record">记录</option>
          </select>

          <select
            className={styles.filterSelect}
            aria-label="复核状态筛选"
            value={selectedReview}
            disabled={!editable}
            onChange={(e) =>
              updateConfig({ reviewStates: e.target.value ? [e.target.value] : [] })
            }
          >
            <option value="">全部状态</option>
            <option value="verified">已验证</option>
            <option value="reviewed">已审阅</option>
            <option value="draft">草稿</option>
            <option value="stale">已过期</option>
          </select>

          <input
            type="text"
            className={styles.filterInput}
            aria-label="按标签筛选"
            placeholder="按标签筛选…"
            value={config.tag ?? ""}
            disabled={!editable}
            onChange={(e) => updateConfig({ tag: e.target.value })}
          />

          <input
            type="text"
            className={styles.filterInput}
            aria-label="关键词筛选"
            placeholder="关键词筛选…"
            value={config.text ?? ""}
            disabled={!editable}
            onChange={(e) => updateConfig({ text: e.target.value })}
          />

          <select
            className={styles.filterSelect}
            aria-label="排序字段"
            value={normalizeSortBy(config.sortBy)}
            disabled={!editable}
            onChange={(e) =>
              updateConfig({ sortBy: e.target.value as QueryConfig["sortBy"] })
            }
          >
            <option value="updatedAt">最近更新</option>
            <option value="createdAt">创建时间</option>
            <option value="title">标题排序</option>
          </select>

          <button
            type="button"
            className={styles.toolBtn}
            disabled={!editable}
            onClick={() =>
              updateConfig({ sortDir: (config.sortDir ?? "desc") === "desc" ? "asc" : "desc" })
            }
            title="切换升序 / 降序"
          >
            {(config.sortDir ?? "desc") === "desc" ? "↓ 降序" : "↑ 升序"}
          </button>
        </div>
      )}

      <div className={styles.body}>
        {error ? (
          <div className={styles.errorBox} role="alert">
            查询失败：{error}
          </div>
        ) : loading && items.length === 0 ? (
          <div className={styles.stateBox}>正在执行跨库查询…</div>
        ) : items.length === 0 ? (
          <div className={styles.stateBox}>没有符合当前条件的页面，请调整筛选条件。</div>
        ) : layout === "table" ? (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>页面</th>
                  <th>类型</th>
                  <th>复核状态</th>
                  <th>标签</th>
                  <th>更新时间</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const icon = readPageIcon(item.props);
                  const review = item.reviewState ?? item.review_state ?? "draft";
                  const updated = item.updatedAt ?? item.updated_at ?? "";
                  const tags = extractItemTags(item.props);
                  return (
                    <tr key={item.id}>
                      <td>
                        <button
                          type="button"
                          className={styles.tableRowBtn}
                          onClick={() => openItem(item.id)}
                        >
                          {icon && <span aria-hidden>{icon}</span>}
                          <span className={styles.rowTitleText}>{item.title || "无标题"}</span>
                        </button>
                      </td>
                      <td>
                        <span className={styles.pill} data-kind={item.type ?? "doc"}>
                          {TYPE_LABELS[item.type ?? "doc"] ?? item.type ?? "文档"}
                        </span>
                      </td>
                      <td>
                        <span className={styles.pill} data-state={review}>
                          {REVIEW_LABELS[review] ?? review}
                        </span>
                      </td>
                      <td>
                        <span className={styles.tagsRow}>
                          {tags.map((t) => (
                            <span key={t} className={styles.tagBadge}>
                              {t}
                            </span>
                          ))}
                        </span>
                      </td>
                      <td className={styles.timeText}>
                        {updated ? formatRelativeTimeZh(updated) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : layout === "list" ? (
          <div className={styles.list}>
            {items.map((item) => {
              const icon = readPageIcon(item.props);
              const review = item.reviewState ?? item.review_state ?? "draft";
              const updated = item.updatedAt ?? item.updated_at ?? "";
              const tags = extractItemTags(item.props);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={styles.listItem}
                  onClick={() => openItem(item.id)}
                >
                  <span className={styles.listMain}>
                    {icon && <span aria-hidden>{icon}</span>}
                    <span className={styles.rowTitleText}>{item.title || "无标题"}</span>
                    <span className={styles.tagsRow}>
                      {tags.map((t) => (
                        <span key={t} className={styles.tagBadge}>
                          {t}
                        </span>
                      ))}
                    </span>
                  </span>
                  <span className={styles.listMeta}>
                    <span className={styles.pill} data-state={review}>
                      {REVIEW_LABELS[review] ?? review}
                    </span>
                    <span className={styles.timeText}>
                      {updated ? formatRelativeTimeZh(updated) : "—"}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className={styles.cardsGrid}>
            {items.map((item) => {
              const icon = readPageIcon(item.props);
              const review = item.reviewState ?? item.review_state ?? "draft";
              const updated = item.updatedAt ?? item.updated_at ?? "";
              const tags = extractItemTags(item.props);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={styles.gridCard}
                  onClick={() => openItem(item.id)}
                >
                  <div className={styles.cardTitle}>
                    {icon ? `${icon} ` : ""}
                    {item.title || "无标题"}
                  </div>
                  {tags.length > 0 && (
                    <div className={styles.tagsRow}>
                      {tags.map((t) => (
                        <span key={t} className={styles.tagBadge}>
                          {t}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className={styles.cardFooter}>
                    <span className={styles.pill} data-state={review}>
                      {REVIEW_LABELS[review] ?? review}
                    </span>
                    <span>{updated ? formatRelativeTimeZh(updated) : "—"}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {nextCursor && (
          <div className={styles.footer}>
            <button
              type="button"
              className={styles.toolBtn}
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? "加载中…" : "加载更多"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
