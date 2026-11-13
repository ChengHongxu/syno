import { useState, useEffect, useCallback } from "react";
import styles from "./Shell.module.css";
import EditorPane from "../editor/EditorPane.tsx";

interface NavNode {
  id: string;
  title: string;
}

interface Props {
  token: string;
  onLogout: () => void;
}

/** 三栏骨架：Rail + Canvas + Panel（互斥抽屉） */
export default function Shell({ token, onLogout }: Props) {
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [activeNode, setActiveNode] = useState<NavNode | null>(null);
  const [nodes, setNodes] = useState<NavNode[]>([]);

  // 拉文档列表（workspace 根节点）
  useEffect(() => {
    fetch("/api/ops/node.list", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    })
      .then((r) => r.json())
      .then((data: unknown) => {
        const rows = (data as { nodes?: { id: string; title?: string }[] }).nodes ?? [];
        setNodes(rows.map((r) => ({ id: r.id, title: r.title ?? "无标题" })));
      })
      .catch(() => {/* 静默：首次启动前没有节点 */});
  }, [token]);

  // ⌘\ 折叠侧栏
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setRailCollapsed((v) => !v);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const selectNode = useCallback((node: NavNode) => {
    setActiveNode(node);
  }, []);

  return (
    <div
      className={styles.shell}
      data-rail-collapsed={String(railCollapsed)}
    >
      {/* ── Rail ── */}
      <nav className={styles.rail} aria-label="工作区导航">
        <div className={styles.railTop}>
          {!railCollapsed && <span className={styles.wordmark}>同知</span>}
          <button
            className={styles.collapseBtn}
            onClick={() => setRailCollapsed((v) => !v)}
            title={railCollapsed ? "展开侧栏 (⌘\\)" : "折叠侧栏 (⌘\\)"}
            aria-expanded={!railCollapsed}
          >
            <CollapseIcon collapsed={railCollapsed} />
          </button>
        </div>

        <ul className={styles.navList} role="listbox" aria-label="文档列表">
          {nodes.length === 0 ? (
            !railCollapsed && (
              <li style={{ padding: "8px 8px", color: "var(--ink-3)", fontSize: 12 }}>
                暂无文档
              </li>
            )
          ) : (
            nodes.map((n) => (
              <li
                key={n.id}
                role="option"
                aria-selected={activeNode?.id === n.id}
                className={styles.navItem}
                onClick={() => selectNode(n)}
                tabIndex={0}
                onKeyDown={(e) => e.key === "Enter" && selectNode(n)}
              >
                <DocIcon className={styles.navIcon} />
                {!railCollapsed && <span className={styles.navLabel}>{n.title}</span>}
              </li>
            ))
          )}
        </ul>

        <div className={styles.railBottom}>
          {!railCollapsed && (
            <button
              className={styles.navItem}
              style={{ width: "100%" }}
              onClick={onLogout}
            >
              <span style={{ fontSize: 12, color: "var(--ink-3)" }}>退出</span>
            </button>
          )}
        </div>
      </nav>

      {/* ── Main (canvas + optional panel) ── */}
      <div className={styles.main} data-panel-open={String(panelOpen)}>
        <div className={styles.canvas}>
          {/* Topbar */}
          <header className={styles.topbar}>
            <span className={styles.breadcrumb}>
              {activeNode?.title ?? "选择一个文档"}
            </span>
            <span className={styles.spacer} />
            <kbd className={styles.kbd}>⌘K</kbd>
            <button
              className={styles.iconBtn}
              onClick={() => setPanelOpen((v) => !v)}
              title="侧边面板 (⌘⇧I)"
              aria-pressed={panelOpen}
            >
              <PanelIcon />
            </button>
          </header>

          {/* Canvas 内容 */}
          <div className={styles.canvasScroll}>
            {activeNode ? (
              <EditorPane key={activeNode.id} nodeId={activeNode.id} token={token} />
            ) : (
              <div className={styles.emptyState}>
                <p className={styles.emptyTitle}>选择左侧文档开始编辑</p>
                <p className={styles.emptyBody}>
                  还没有文档？可以通过 REST API 或 MCP 创建第一个节点，
                  它会出现在这里。
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Panel (互斥抽屉) */}
        {panelOpen && (
          <aside className={styles.panel} aria-label="详情面板">
            <p className={styles.panelTitle}>反向链接</p>
            <p style={{ fontSize: 12, color: "var(--ink-3)" }}>
              {activeNode ? `「${activeNode.title}」尚无反向链接。` : "未选中文档。"}
            </p>
          </aside>
        )}
      </div>
    </div>
  );
}

/* ── 内联 SVG 图标（Lucide 风格，24px viewBox） ── */
function CollapseIcon({ collapsed }: { collapsed: boolean }) {
  return collapsed ? (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M13 19l7-7-7-7" /><path d="M4 12h16" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M11 19l-7-7 7-7" /><path d="M4 12h16" />
    </svg>
  );
}

function DocIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
      <polyline points="10 9 9 9 8 9" />
    </svg>
  );
}

function PanelIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
    </svg>
  );
}
