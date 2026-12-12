import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Modal } from "@syno/ui";
import { FileDocIcon, TableIcon } from "../components/icons.tsx";
import { SearchIcon } from "./shell/icons.tsx";
import { formatRelativeTimeZh, readPageIcon } from "../lib/page-identity.ts";
import type { HomeNodeItem } from "./HomePane.tsx";
import styles from "./AllPagesModal.module.css";

interface Props {
  open: boolean;
  nodes: HomeNodeItem[];
  spaceName: string;
  onClose: () => void;
  onOpenNode: (nodeId: string) => void;
}

type Filter = "all" | "doc" | "collection";

const FILTER_LABEL: Record<Filter, string> = {
  all: "全部",
  doc: "文档",
  collection: "数据库",
};

export default function AllPagesModal({ open, nodes, spaceName, onClose, onOpenNode }: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const listRef = useRef<HTMLUListElement>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return [...nodes]
      .filter((node) => {
        if (filter === "doc" && node.type === "collection") return false;
        if (filter === "collection" && node.type !== "collection") return false;
        if (!needle) return true;
        return (node.title || "无标题").toLocaleLowerCase().includes(needle);
      })
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }, [nodes, query, filter]);

  const openFirst = () => {
    const first = filtered[0];
    if (!first) return;
    onOpenNode(first.id);
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      openFirst();
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="全部页面"
      size="lg"
      aria-label="全部页面"
    >
      <div className={styles.toolbar}>
        <div className={styles.searchBox}>
          <SearchIcon />
          <input
            className={styles.searchInput}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={`在「${spaceName}」中按标题筛选`}
            aria-label="按标题筛选页面"
            autoFocus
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
        <div className={styles.filters} role="radiogroup" aria-label="页面类型">
          {(Object.keys(FILTER_LABEL) as Filter[]).map((key) => (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={filter === key}
              className={styles.filterBtn}
              onClick={() => setFilter(key)}
            >
              {FILTER_LABEL[key]}
            </button>
          ))}
        </div>
      </div>

      <p className={styles.summary} aria-live="polite">
        {filtered.length} 个页面
        {query ? ` · 匹配「${query.trim()}」` : ""}
      </p>

      <ul className={styles.list} ref={listRef} aria-label="页面列表">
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
                  onClick={() => {
                    onOpenNode(node.id);
                    onClose();
                  }}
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
                    <span className={styles.rowMeta}>
                      {isCollection ? "数据库" : "文档"}
                      {timeText ? ` · ${timeText}` : ""}
                    </span>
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
