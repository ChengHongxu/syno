import { Button, DialogFooter } from "@syno/ui";
import { useEffect, useMemo, useState } from "react";
import { readPageIcon } from "../lib/page-identity.ts";
import { FileDocIcon, TableIcon, XIcon } from "../components/icons.tsx";
import styles from "./MoveNodeModal.module.css";

export interface MoveCandidateNode {
  id: string;
  title: string;
  type?: string;
  spaceId?: string;
  parentId?: string | null;
  props?: Record<string, unknown>;
}

interface Props {
  node: MoveCandidateNode;
  nodes: MoveCandidateNode[];
  spaceName: string;
  onMove: (targetParentId: string | null) => Promise<void>;
  onClose: () => void;
}

function collectExcludedIds(nodes: MoveCandidateNode[], rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    const list = children.get(n.parentId) ?? [];
    list.push(n.id);
    children.set(n.parentId, list);
  }
  const excluded = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const childId of children.get(cur) ?? []) {
      if (!excluded.has(childId)) {
        excluded.add(childId);
        stack.push(childId);
      }
    }
  }
  return excluded;
}

export default function MoveNodeModal({ node, nodes, spaceName, onMove, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);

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

  const candidates = useMemo(() => {
    const excluded = collectExcludedIds(nodes, node.id);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const depthOf = (id: string): number => {
      let d = 0;
      let cur = byId.get(id)?.parentId ?? null;
      const seen = new Set<string>([id]);
      while (cur && !seen.has(cur) && d < 8) {
        seen.add(cur);
        d += 1;
        cur = byId.get(cur)?.parentId ?? null;
      }
      return d;
    };

    const q = query.trim().toLowerCase();
    return nodes
      .filter((n) => !excluded.has(n.id) && n.type !== "record")
      .filter((n) => !q || (n.title || "无标题").toLowerCase().includes(q))
      .map((n) => ({ node: n, depth: depthOf(n.id) }));
  }, [nodes, node.id, query]);

  const handlePick = async (parentId: string | null) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onMove(parentId);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label="移动页面"
      data-testid="move-node-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.modal}>
        <div className={styles.header}>
          <h2 className={styles.title}>
            移动「{node.title || "无标题"}」到…
          </h2>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭移动弹窗"
          >
            <XIcon size={16} />
          </button>
        </div>

        <div className={styles.searchBar}>
          <input
            type="search"
            className={styles.searchInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索目标父页面…"
            aria-label="搜索目标父页面"
            data-testid="move-node-search"
            autoFocus
          />
        </div>

        <div className={styles.listWrap}>
          <button
            type="button"
            className={styles.option}
            disabled={submitting}
            data-current={!node.parentId ? "true" : undefined}
            data-testid="move-target-root"
            onClick={() => void handlePick(null)}
          >
            <span className={styles.optionIcon} aria-hidden>
              <HomeIcon />
            </span>
            <span className={styles.optionText}>空间根级（{spaceName}）</span>
            {!node.parentId && <span className={styles.currentBadge}>当前位置</span>}
          </button>

          {candidates.length === 0 ? (
            <p className={styles.empty}>没有可选的目标页面</p>
          ) : (
            candidates.map(({ node: item, depth }) => {
              const icon = readPageIcon(item.props);
              const isCurrent = node.parentId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={styles.option}
                  style={{ paddingLeft: 12 + depth * 14 }}
                  disabled={submitting}
                  data-current={isCurrent ? "true" : undefined}
                  data-move-target-id={item.id}
                  onClick={() => void handlePick(item.id)}
                >
                  <span className={styles.optionIcon} aria-hidden>
                    {icon ? (
                      icon
                    ) : item.type === "collection" ? (
                      <TableIcon size={16} />
                    ) : (
                      <FileDocIcon size={16} />
                    )}
                  </span>
                  <span className={styles.optionText}>{item.title || "无标题"}</span>
                  {isCurrent && <span className={styles.currentBadge}>当前位置</span>}
                </button>
              );
            })
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>取消</Button>
        </DialogFooter>
      </div>
    </div>
  );
}

function HomeIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M2.5 7.5 8 2.75l5.5 4.75" />
      <path d="M4 6.5V13a.75.75 0 0 0 .75.75h6.5A.75.75 0 0 0 12 13V6.5" />
    </svg>
  );
}
