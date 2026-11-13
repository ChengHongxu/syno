import { useState, useEffect, useCallback, useRef } from "react";
import styles from "./Shell.module.css";
import EditorPane from "../editor/EditorPane.tsx";
import { callOp } from "../lib/api.ts";
import { downloadMarkdown, exportMarkdown, importMarkdown, importVault } from "../lib/doc-io.ts";
import type { BlockIdExport } from "@syno/editor";
import SearchPalette from "../editor/search/SearchPalette.tsx";
import TableView from "../editor/collection/TableView.tsx";

interface NavNode {
  id: string;
  title: string;
  type?: string;
}

interface SpaceRow {
  id: string;
  name: string;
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
  const [defaultSpaceId, setDefaultSpaceId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [liveTitle, setLiveTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const vaultInputRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  // 拉第一个可用空间（用于新建文档的目标）
  useEffect(() => {
    callOp<{ spaces: SpaceRow[] }>("space.list", {}, token)
      .then((data) => {
        const first = data.spaces[0];
        if (first) setDefaultSpaceId(first.id);
      })
      .catch(() => {});
  }, [token]);

  // 拉文档列表
  const refreshNodes = useCallback(() => {
    callOp<{ nodes: NavNode[] }>("node.list", {}, token)
      .then((data) => setNodes(data.nodes))
      .catch(() => {});
  }, [token]);

  useEffect(() => { refreshNodes(); }, [refreshNodes]);

  // ⌘\ 折叠侧栏 / ⌘K 检索
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setRailCollapsed((v) => !v);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const selectNode = useCallback((node: NavNode) => {
    setActiveNode(node);
    setLiveTitle(null); // 切换文档时清空，等 EditorPane 拉到新标题
  }, []);

  /** 检索结果跳转：命中项可能不在当前列表里，先确保它在导航中 */
  const openById = useCallback(
    (nodeId: string) => {
      const known = nodes.find((n) => n.id === nodeId);
      if (known) {
        selectNode(known);
        return;
      }
      callOp<{ node: NavNode }>("node.get", { nodeId, includeDoc: false }, token)
        .then((data) => {
          // 补进列表，否则面包屑有标题、左栏却找不到它
          setNodes((prev) => (prev.some((n) => n.id === data.node.id) ? prev : [data.node, ...prev]));
          selectNode(data.node);
        })
        .catch(() => {});
    },
    [nodes, selectNode, token],
  );

  async function createDoc() {
    if (!defaultSpaceId || creating) return;
    setCreating(true);
    try {
      const data = await callOp<{ node: NavNode }>("node.create", {
        spaceId: defaultSpaceId,
        type: "doc",
        title: "",
      }, token);
      refreshNodes();
      setActiveNode(data.node);
    } catch {
      // 静默：服务器报错会在控制台打印
    } finally {
      setCreating(false);
    }
  }

  async function exportDoc(blockIds: BlockIdExport) {
    if (!activeNode || busy) return;
    setExportMenuOpen(false);
    setBusy("export");
    try {
      const { title, markdown } = await exportMarkdown(activeNode.id, token, blockIds);
      downloadMarkdown(liveTitle ?? activeNode.title ?? title, markdown);
    } catch (e) {
      setNotice(e instanceof Error ? `导出失败：${e.message}` : "导出失败");
    } finally {
      setBusy(null);
    }
  }

  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // 清空 value，同一个文件连续选两次也能触发 change
    e.target.value = "";
    if (!file || !defaultSpaceId || busy) return;

    setBusy("import");
    try {
      const node = await importMarkdown(file, defaultSpaceId, token);
      refreshNodes();
      selectNode(node);
    } catch (err) {
      setNotice(err instanceof Error ? `导入失败：${err.message}` : "导入失败");
    } finally {
      setBusy(null);
    }
  }

  /** 整个 Obsidian vault：保留相对路径用于报告，逐个导入并汇总 */
  async function onPickVault(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0 || !defaultSpaceId || busy) return;

    setBusy("import");
    setNotice(null);
    try {
      const result = await importVault(files, defaultSpaceId, token, (done, total) => {
        setProgress(`导入中 ${done}/${total}`);
      });
      refreshNodes();
      const first = result.imported[0];
      if (first) selectNode({ id: first.id, title: first.title, type: "doc" });

      const failed = result.skipped.length;
      setNotice(
        `导入 ${result.imported.length} 篇` +
          (failed > 0 ? `，跳过 ${failed} 个（${result.skipped[0]!.path}：${result.skipped[0]!.reason}）` : ""),
      );
    } catch (err) {
      setNotice(err instanceof Error ? `导入失败：${err.message}` : "导入失败");
    } finally {
      setProgress(null);
      setBusy(null);
    }
  }

  return (
    <div
      className={styles.shell}
      data-rail-collapsed={String(railCollapsed)}
    >
      {/* ── Rail ── */}
      <nav className={styles.rail} aria-label="工作区导航">
        <div className={styles.railTop}>
          {!railCollapsed && <span className={styles.wordmark}>同知</span>}
          {!railCollapsed && (
            <button
              className={styles.iconBtn}
              onClick={createDoc}
              disabled={creating || !defaultSpaceId}
              title="新建文档"
              aria-label="新建文档"
              style={{ marginLeft: "auto" }}
            >
              <PlusIcon />
            </button>
          )}
          <button
            className={styles.collapseBtn}
            onClick={() => setRailCollapsed((v) => !v)}
            title={railCollapsed ? "展开侧栏 (⌘\\)" : "折叠侧栏 (⌘\\)"}
            aria-expanded={!railCollapsed}
            style={railCollapsed ? {} : { marginLeft: 4 }}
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
                {n.type === "collection" ? (
                  <CollectionIcon className={styles.navIcon} />
                ) : (
                  <DocIcon className={styles.navIcon} />
                )}
                {!railCollapsed && <span className={styles.navLabel}>{n.title || "无标题"}</span>}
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
              {liveTitle ?? activeNode?.title ?? "选择一个文档"}
            </span>
            <span className={styles.spacer} />

            <input
              ref={fileInputRef}
              type="file"
              accept=".md,.markdown,.txt,text/markdown,text/plain"
              onChange={onPickFile}
              hidden
            />
            {/* webkitdirectory 让选择器只接受目录。React 的类型定义里没有这个
                （也不是标准属性），用展开方式传，避免 as any 污染整行 */}
            <input
              ref={vaultInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              onChange={onPickVault}
              hidden
            />
            <button
              className={styles.iconBtn}
              onClick={() => fileInputRef.current?.click()}
              disabled={!defaultSpaceId || busy !== null}
              title="导入 Markdown（新建文档）"
              aria-label="导入 Markdown"
            >
              <ImportIcon />
            </button>
            <button
              className={styles.iconBtn}
              onClick={() => vaultInputRef.current?.click()}
              disabled={!defaultSpaceId || busy !== null}
              title="导入 Obsidian vault（选择文件夹）"
              aria-label="导入 Obsidian vault"
            >
              <VaultIcon />
            </button>
            <div className={styles.exportWrap}>
              <button
                className={styles.iconBtn}
                onClick={() => setExportMenuOpen((v) => !v)}
                disabled={!activeNode || busy !== null}
                title="导出为 Markdown"
                aria-label="导出为 Markdown"
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
              >
                <ExportIcon />
              </button>
              {exportMenuOpen && (
                <div className={styles.exportMenu} role="menu">
                  <p className={styles.exportLabel}>块 ID 注释</p>
                  <button role="menuitem" className={styles.exportItem} onClick={() => void exportDoc("none")}>
                    <span>不导出</span>
                    <span className={styles.exportHint}>干净的标准 Markdown</span>
                  </button>
                  <button role="menuitem" className={styles.exportItem} onClick={() => void exportDoc("referenced")}>
                    <span>仅被引用的块</span>
                    <span className={styles.exportHint}>默认，块引用需要它</span>
                  </button>
                  <button role="menuitem" className={styles.exportItem} onClick={() => void exportDoc("all")}>
                    <span>全部块</span>
                    <span className={styles.exportHint}>每块都带 ID 注释</span>
                  </button>
                </div>
              )}
            </div>

            <button
              className={styles.kbd}
              onClick={() => setSearchOpen(true)}
              title="检索 (⌘K)"
              aria-label="检索文档"
            >
              ⌘K
            </button>
            <button
              className={styles.iconBtn}
              onClick={() => setPanelOpen((v) => !v)}
              title="侧边面板 (⌘⇧I)"
              aria-pressed={panelOpen}
            >
              <PanelIcon />
            </button>
          </header>

          {progress && (
            <div className={styles.notice} role="status" aria-live="polite">
              <span>{progress}</span>
            </div>
          )}
          {notice && (
            <div className={styles.notice} role="status">
              <span>{notice}</span>
              <button className={styles.noticeClose} onClick={() => setNotice(null)} aria-label="关闭提示">
                ×
              </button>
            </div>
          )}

          {/* Canvas 内容 */}
          <div className={styles.canvasScroll}>
            {activeNode ? (
              activeNode.type === "collection" ? (
                <div className={styles.collectionPane}>
                  <h1 className={styles.collectionTitle}>{liveTitle ?? activeNode.title ?? "未命名集合"}</h1>
                  <TableView key={activeNode.id} collectionId={activeNode.id} token={token} />
                </div>
              ) : (
                <EditorPane key={activeNode.id} nodeId={activeNode.id} token={token} onTitleChange={setLiveTitle} />
              )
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
function ImportIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 5 17 10" /><line x1="12" y1="5" x2="12" y2="16" />
    </svg>
  );
}

function ExportIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function VaultIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      <path d="M12 11v5" /><path d="m9.5 13.5 2.5-2.5 2.5 2.5" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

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

function CollectionIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="3" y1="10" x2="21" y2="10" />
      <line x1="9" y1="10" x2="9" y2="20" />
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
