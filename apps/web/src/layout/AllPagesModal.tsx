import { useMemo, useState } from "react";
import { Modal } from "@syno/ui";
import { FileDocIcon, TableIcon } from "../components/icons.tsx";
import { SearchIcon } from "./shell/icons.tsx";
import { formatRelativeTimeZh, readPageIcon } from "../lib/page-identity.ts";
import { rankPageTags, selectAllPages, type PageFilter, type PageSort } from "./all-pages.ts";
import { TagFilters } from "../components/TagFilters.tsx";
import type { NavNode, SpaceRow } from "./shell/types.ts";
import styles from "./AllPagesModal.module.css";

interface Props {
  nodes: NavNode[];
  spaces: SpaceRow[];
  spaceName: string;
  onClose: () => void;
  onOpenNode: (nodeId: string) => void;
}

const FILTERS = [
  ["all", "全部"],
  ["doc", "文档"],
  ["collection", "数据库"],
] as const;

export default function AllPagesModal({ nodes, spaces, spaceName, onClose, onOpenNode }: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PageFilter>("all");
  const [sortBy, setSortBy] = useState<PageSort>("updatedAt");

  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const defaults = useMemo(() => new Map(spaces.map((space) => [space.id, space.defaultTags ?? []])), [spaces]);
  const topTags = useMemo(() => rankPageTags(nodes, defaults).slice(0, 15), [nodes, defaults]);
  const filtered = useMemo(() => selectAllPages(nodes, query, filter, sortBy, selectedTags, defaults),
    [nodes, query, filter, sortBy, selectedTags, defaults]);

  const openNode = (nodeId: string) => {
    onOpenNode(nodeId);
    onClose();
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="全部页面"
      size="lg"
    >
      <div className={styles.toolbar}>
        <div className={styles.searchBox}>
          <SearchIcon />
          <input
            className={styles.searchInput}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== "Enter") return;
              event.preventDefault();
              const first = filtered[0];
              if (first) openNode(first.id);
            }}
            placeholder={`在「${spaceName}」中按标题筛选`}
            aria-label="按标题筛选页面"
          />
          {query && (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={() => setQuery("")}
              aria-label="清空筛选"
            >
              清除
            </button>
          )}
        </div>
        <div className={styles.filters} role="group" aria-label="页面类型">
          {FILTERS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={filter === key}
              className={styles.filterBtn}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          className={styles.sortSelect}
          aria-label="页面排序"
          value={sortBy}
          onChange={(event) => setSortBy(event.target.value === "title" ? "title" : "updatedAt")}
        >
          <option value="updatedAt">最近编辑</option>
          <option value="title">按标题</option>
        </select>
      </div>

      <TagFilters tags={topTags} selected={selectedTags} onChange={setSelectedTags} />

      <p className={styles.summary} aria-live="polite">
        {filtered.length} 个页面
        {query ? ` · 匹配「${query.trim()}」` : ""}
      </p>

      <ul className={styles.list} aria-label="页面列表">
        {filtered.length === 0 ? (
          <li className={styles.empty}>没有找到匹配的页面，换个关键词试试。</li>
        ) : (
          filtered.map((node) => {
            const icon = readPageIcon(node.props);
            const isCollection = node.type === "collection";
            const timeText = formatRelativeTimeZh(node.updatedAt, "编辑");
            return (
              <li key={node.id}>
                <button
                  type="button"
                  className={styles.row}
                  data-node-id={node.id}
                  onClick={() => openNode(node.id)}
                >
                  <span className={styles.rowIcon} aria-hidden>
                    {icon ? (
                      <span className={styles.rowEmoji}>{icon}</span>
                    ) : isCollection ? (
                      <TableIcon size={16} />
                    ) : (
                      <FileDocIcon size={16} />
                    )}
                  </span>
                  <span className={styles.rowMain}>
                    <span className={styles.rowTitle}>{node.title || "无标题"}</span>
                    {timeText && <span className={styles.rowMeta}>{timeText}</span>}
                  </span>
                  <span className={styles.rowType}>{isCollection ? "数据库" : "文档"}</span>
                </button>
              </li>
            );
          })
        )}
      </ul>
    </Modal>
  );
}
