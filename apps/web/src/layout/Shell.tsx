import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import styles from "./Shell.module.css";
import EditorPane from "../editor/EditorPane.tsx";
import { callOp } from "../lib/api.ts";
import { downloadMarkdown, exportMarkdown, importMarkdown, importVault } from "../lib/doc-io.ts";
import type { BlockIdExport, MarkdownWarning } from "@syno/editor";
import SearchPalette from "../editor/search/SearchPalette.tsx";
import TableView from "../editor/collection/TableView.tsx";
import AuditPanel from "./AuditPanel.tsx";
import ProposalInbox from "../proposals/ProposalInbox.tsx";

interface NavNode {
  id: string;
  title: string;
  type?: string;
  parentId?: string | null;
}

interface SpaceRow {
  id: string;
  name: string;
}

interface Props {
  token: string;
  onLogout: () => void;
}

/** 顶栏下方的提示：一句结论，必要时附逐条明细和修改建议 */
interface Notice {
  title: string;
  items?: string[];
  hint?: string;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 提示里最多列这么多条明细，其余合并成「等 N 项」 */
const NOTICE_ITEMS = 8;

function capItems(items: string[]): string[] {
  if (items.length <= NOTICE_ITEMS) return items;
  return [...items.slice(0, NOTICE_ITEMS), `……等共 ${items.length} 项`];
}

/** 一条降级说明：现象（次数）：样例 —— 怎么改 */
function describeWarning(w: MarkdownWarning): string {
  const count = w.count > 1 ? `（${w.count} 处）` : "";
  const sample = w.sample ? `，如「${w.sample}」` : "";
  return `${w.message}${count}${sample}。${w.hint}`;
}

/** node.list 单页上限。侧栏翻页取全，见 refreshNodes */
const NODE_PAGE = 200;

/** 窄屏断点，与 Shell.module.css 末尾的 @media 一致 */
const NARROW = "(max-width: 1023px)";

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW);
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

/** 三栏骨架：Rail + Canvas + Panel（互斥抽屉） */
export default function Shell({ token, onLogout }: Props) {
  const narrow = useNarrow();
  const [railCollapsed, setRailCollapsed] = useState(false);
  // 窄屏下侧栏不占列，改成浮层抽屉；折叠成 48px 图标条只在宽屏有意义
  const [drawerOpen, setDrawerOpen] = useState(false);
  const collapsed = railCollapsed && !narrow;
  const [panelOpen, setPanelOpen] = useState(false);
  const [activeNode, setActiveNode] = useState<NavNode | null>(null);
  const [nodes, setNodes] = useState<NavNode[]>([]);
  const [defaultSpaceId, setDefaultSpaceId] = useState<string | null>(null);
  const [spaceName, setSpaceName] = useState("工作空间");
  const [creating, setCreating] = useState(false);
  const [liveTitle, setLiveTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const vaultInputRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
  const [inboxOpen, setInboxOpen] = useState(false);

  useEffect(() => {
    callOp<{ spaces: SpaceRow[] }>("space.list", {}, token)
      .then((data) => {
        const first = data.spaces[0];
        if (first) {
          setDefaultSpaceId(first.id);
          setSpaceName(first.name);
        }
      })
      .catch((e) => setNotice({ title: `加载工作空间失败：${errText(e)}`, hint: "新建和导入需要工作空间，请刷新页面重试" }));
  }, [token]);

  const refreshNodes = useCallback(() => {
    const all: NavNode[] = [];
    const page = (after?: { sortKey: string; id: string }): Promise<void> =>
      callOp<{ nodes: NavNode[]; nextCursor: { sortKey: string; id: string } | null }>(
        "node.list",
        { limit: NODE_PAGE, after },
        token,
      ).then((data) => {
        all.push(...data.nodes);
        if (data.nextCursor) return page(data.nextCursor);
        setNodes(all);
      });
    page().catch((e) => setNotice({ title: `加载文档列表失败：${errText(e)}`, hint: "侧栏可能不完整，请刷新页面重试" }));
  }, [token]);

  useEffect(() => { refreshNodes(); }, [refreshNodes]);

  // 窄屏下两个抽屉互斥：同时只开一个，另一个让位
  const toggleRail = useCallback(() => {
    if (!narrow) {
      setRailCollapsed((v) => !v);
      return;
    }
    setDrawerOpen((v) => !v);
    setPanelOpen(false);
  }, [narrow]);

  const togglePanel = useCallback(() => {
    setPanelOpen((v) => !v);
    if (narrow) setDrawerOpen(false);
  }, [narrow]);

  const closeOverlays = useCallback(() => {
    setDrawerOpen(false);
    setPanelOpen(false);
  }, []);

  const overlayOpen = narrow && (drawerOpen || panelOpen);

  // ⌘\ 折叠侧栏 / ⌘K 检索 / ⌘⇧I 面板 / Esc 关闭窄屏抽屉
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && overlayOpen) {
        closeOverlays();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        toggleRail();
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        togglePanel();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [overlayOpen, closeOverlays, toggleRail, togglePanel]);

  const selectNode = useCallback((node: NavNode) => {
    setActiveNode(node);
    setLiveTitle(null);
    setDrawerOpen(false);
  }, []);

  const openById = useCallback(
    (nodeId: string) => {
      const known = nodes.find((n) => n.id === nodeId);
      if (known) {
        selectNode(known);
        return;
      }
      callOp<{ node: NavNode }>("node.get", { nodeId, includeDoc: false }, token)
        .then((data) => {
          setNodes((prev) => (prev.some((n) => n.id === data.node.id) ? prev : [data.node, ...prev]));
          selectNode(data.node);
        })
        .catch((e) => setNotice({ title: `打开文档失败：${errText(e)}`, hint: "文档可能已被删除，或链接里的 ID 有误" }));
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
      setDrawerOpen(false);
    } catch (e) {
      setNotice({ title: `新建文档失败：${errText(e)}` });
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
      setNotice({ title: `导出失败：${errText(e)}` });
    } finally {
      setBusy(null);
    }
  }

  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !defaultSpaceId || busy) return;

    setBusy("import");
    try {
      const { node, warnings } = await importMarkdown(file, defaultSpaceId, token);
      refreshNodes();
      selectNode(node);
      setNotice(
        warnings.length > 0
          ? {
              title: `已导入「${node.title || file.name}」，但有 ${warnings.length} 类写法没能完整转换`,
              items: capItems(warnings.map(describeWarning)),
            }
          : null,
      );
    } catch (err) {
      setNotice({ title: `导入「${file.name}」失败：${errText(err)}` });
    } finally {
      setBusy(null);
    }
  }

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

      const parts = [`导入 ${result.imported.length} 篇`];
      if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.length} 个`);
      if (result.warned.length > 0) parts.push(`${result.warned.length} 篇有写法没能完整转换`);
      const items = [
        ...result.skipped.map((s) => `跳过 ${s.path}：${s.reason}`),
        ...result.warned.map((w) => `${w.path}：${w.warnings.map((x) => x.message + (x.count > 1 ? `（${x.count} 处）` : "")).join("；")}`),
      ];
      setNotice({
        title: parts.join("，"),
        items: items.length > 0 ? capItems(items) : undefined,
        hint: result.warned.length > 0 ? "单独导入某篇可以看到每类问题的修改建议" : undefined,
      });
    } catch (err) {
      setNotice({ title: `导入失败：${errText(err)}` });
    } finally {
      setProgress(null);
      setBusy(null);
    }
  }

  async function deleteNode(node: NavNode) {
    const descendants = countDescendants(nodes, node.id);
    const label = node.title || "无标题";
    const message = descendants > 0
      ? `删除「${label}」及其下 ${descendants} 个子节点？`
      : `删除「${label}」？`;
    if (!window.confirm(message)) return;
    try {
      const res = await callOp<{ deletedIds: string[] }>("node.delete", { nodeId: node.id }, token);
      if (activeNode && res.deletedIds.includes(activeNode.id)) setActiveNode(null);
      refreshNodes();
    } catch (e) {
      setNotice({ title: `删除失败：${errText(e)}` });
    }
  }

  const tree = useMemo(() => buildTree(nodes), [nodes]);

  const docTitle = liveTitle ?? activeNode?.title ?? "";

  return (
    <div className={styles.shell} data-rail-collapsed={String(collapsed)} data-drawer-open={String(narrow && drawerOpen)}>
      {/* ── Rail ── */}
      <nav className={styles.rail} aria-label="工作区导航">
        <div className={styles.railTop}>
          {!collapsed && <span className={styles.wordmark}>{spaceName}</span>}
          {!collapsed && (
            <button
              className={styles.iconBtn}
              onClick={createDoc}
              disabled={creating || !defaultSpaceId}
              title="新建文档"
              aria-label="新建文档"
            >
              <PlusIcon />
            </button>
          )}
          <button
            className={styles.collapseBtn}
            onClick={toggleRail}
            title={narrow ? "关闭侧栏 (Esc)" : collapsed ? "展开侧栏 (⌘\\)" : "折叠侧栏 (⌘\\)"}
            aria-expanded={!collapsed}
          >
            <CollapseIcon collapsed={collapsed} />
          </button>
        </div>

        {!collapsed && (
          <button className={styles.searchBox} onClick={() => setSearchOpen(true)} title="检索 (⌘K)">
            <SearchIcon />
            <span>搜索文档、块、命令…</span>
            <kbd>⌘K</kbd>
          </button>
        )}

        <div className={styles.navTree}>
          {!collapsed && (
            <div className={styles.navSection}>
              <p className={styles.navLabel}>导航</p>
              <button className={styles.navItem} onClick={() => { setActiveNode(null); setDrawerOpen(false); }}>
                <HomeIcon />
                <span className={styles.navText}>首页</span>
              </button>
              <button className={styles.navItem} onClick={() => { setInboxOpen(true); setDrawerOpen(false); }}>
                <InboxIcon />
                <span className={styles.navText}>收件箱</span>
              </button>
            </div>
          )}

          <div className={styles.navSection} style={{ borderBottom: "none", flex: 1 }}>
            {!collapsed && <p className={styles.navLabel}>空间</p>}
            <ul className={styles.navList} role="listbox" aria-label="文档列表">
              {nodes.length === 0 ? (
                !collapsed && <li className={styles.navEmpty}>暂无文档</li>
              ) : (
                tree.map((entry) => (
                  <TreeRow
                    key={entry.node.id}
                    entry={entry}
                    depth={0}
                    collapsed={collapsed}
                    collapsedFolders={collapsedFolders}
                    activeId={activeNode?.id ?? null}
                    onToggle={(id) =>
                      setCollapsedFolders((prev) => {
                        const next = new Set(prev);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      })
                    }
                    onSelect={selectNode}
                    onDelete={(n) => void deleteNode(n)}
                  />
                ))
              )}
            </ul>
          </div>
        </div>

        <div className={styles.railBottom}>
          {!collapsed && (
            <div className={styles.agentStatus} title="知识助手通过 MCP 接入">
              <span className={styles.agentDot} aria-hidden />
              <span className={styles.agentLabel}>知识助手</span>
              <span className={styles.agentCount}>在线</span>
            </div>
          )}
          <button className={styles.logoutBtn} onClick={onLogout} title="退出登录" aria-label="退出登录">
            <LogoutIcon />
          </button>
        </div>
      </nav>

      {/* ── Main ── */}
      <div className={styles.main} data-panel-open={String(panelOpen)}>
        <div className={styles.canvas}>
          <header className={styles.topbar}>
            {narrow && (
              <button
                className={styles.iconBtn}
                onClick={toggleRail}
                title="打开侧栏 (⌘\\)"
                aria-label="打开侧栏"
                aria-expanded={drawerOpen}
              >
                <MenuIcon />
              </button>
            )}
            <nav className={styles.breadcrumb} aria-label="当前位置">
              <span>{spaceName}</span>
              {activeNode && (
                <>
                  <span className={styles.breadcrumbSep} aria-hidden>/</span>
                  <span className={styles.breadcrumbCurrent}>{docTitle || "无标题"}</span>
                </>
              )}
            </nav>
            <span className={styles.spacer} />

            <input ref={fileInputRef} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" onChange={onPickFile} hidden />
            <input
              ref={vaultInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              onChange={onPickVault}
              hidden
            />
            <button
              className={styles.actionBtn}
              onClick={() => fileInputRef.current?.click()}
              disabled={!defaultSpaceId || busy !== null}
              title="导入 Markdown（新建文档）"
            >
              <ImportIcon />
              <span>导入</span>
            </button>
            <button
              className={styles.actionBtn}
              onClick={() => vaultInputRef.current?.click()}
              disabled={!defaultSpaceId || busy !== null}
              title="导入 Obsidian vault（选择文件夹）"
            >
              <VaultIcon />
              <span>Vault</span>
            </button>
            <div className={styles.exportWrap}>
              <button
                className={styles.actionBtn}
                onClick={() => setExportMenuOpen((v) => !v)}
                disabled={!activeNode || busy !== null}
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
              >
                <ExportIcon />
                <span>导出</span>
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
              className={styles.actionBtn}
              onClick={togglePanel}
              aria-pressed={panelOpen}
              title="审计面板 (⌘⇧I)"
            >
              <PanelIcon />
              <span>审计</span>
            </button>
          </header>

          {progress && (
            <div className={styles.notice} role="status" aria-live="polite">
              <span>{progress}</span>
            </div>
          )}
          {notice && (
            <div className={styles.notice} role="status">
              <div className={styles.noticeBody}>
                <div>{notice.title}</div>
                {notice.items && (
                  <ul className={styles.noticeItems}>
                    {notice.items.map((item, i) => <li key={i}>{item}</li>)}
                  </ul>
                )}
                {notice.hint && <div className={styles.noticeHint}>{notice.hint}</div>}
              </div>
              <button className={styles.noticeClose} onClick={() => setNotice(null)} aria-label="关闭提示">×</button>
            </div>
          )}

          <div className={styles.canvasScroll}>
            {activeNode ? (
              activeNode.type === "collection" ? (
                <div className={styles.collectionPane}>
                  <h1 className={styles.collectionTitle}>{docTitle || "未命名集合"}</h1>
                  <TableView key={activeNode.id} collectionId={activeNode.id} token={token} />
                </div>
              ) : (
                <EditorPane key={activeNode.id} nodeId={activeNode.id} token={token} onTitleChange={setLiveTitle} />
              )
            ) : (
              <div className={styles.emptyState}>
                <p className={styles.emptyTitle}>{narrow ? "打开侧栏选择文档" : "选择左侧文档开始编辑"}</p>
                <p className={styles.emptyBody}>
                  还没有文档？点左上角的加号新建一篇，或从顶栏导入 Markdown。
                </p>
              </div>
            )}
          </div>
        </div>

        {panelOpen && (
          <AuditPanel
            token={token}
            nodeId={activeNode?.id ?? null}
            nodeTitle={docTitle || null}
          />
        )}
      </div>

      {overlayOpen && <div className={styles.scrim} onClick={closeOverlays} aria-hidden />}

      <SearchPalette
        open={searchOpen}
        token={token}
        onClose={() => setSearchOpen(false)}
        onPick={(id) => {
          setSearchOpen(false);
          openById(id);
        }}
      />

      {inboxOpen && (
        <ProposalInbox
          token={token}
          onClose={() => setInboxOpen(false)}
        />
      )}

      {activeNode?.type === "collection" && (
        <TableView nodeId={activeNode.id} token={token} />
      )}
    </div>
  );
}

interface TreeEntry {
  node: NavNode;
  children: TreeEntry[];
}

/** 按 parentId 组树。父节点不在列表里的（分页截断）当作根，避免整棵子树消失。 */
function buildTree(nodes: NavNode[]): TreeEntry[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const children = new Map<string | null, NavNode[]>();
  for (const n of nodes) {
    const parent = n.parentId && byId.has(n.parentId) ? n.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(n);
    children.set(parent, list);
  }
  const walk = (parent: string | null): TreeEntry[] =>
    (children.get(parent) ?? []).map((node) => ({ node, children: walk(node.id) }));
  return walk(null);
}

function countDescendants(nodes: NavNode[], rootId: string): number {
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    const list = children.get(n.parentId) ?? [];
    list.push(n.id);
    children.set(n.parentId, list);
  }
  let count = 0;
  const stack = [...(children.get(rootId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    count++;
    stack.push(...(children.get(id) ?? []));
  }
  return count;
}

function TreeRow({
  entry,
  depth,
  collapsed,
  collapsedFolders,
  activeId,
  onToggle,
  onSelect,
  onDelete,
}: {
  entry: TreeEntry;
  depth: number;
  collapsed: boolean;
  collapsedFolders: Set<string>;
  activeId: string | null;
  onToggle: (id: string) => void;
  onSelect: (node: NavNode) => void;
  onDelete: (node: NavNode) => void;
}) {
  const { node, children } = entry;
  const hasChildren = children.length > 0;
  const folded = collapsedFolders.has(node.id);

  return (
    <>
      <li
        role="option"
        aria-selected={activeId === node.id}
        className={styles.navItem}
        style={{ paddingLeft: collapsed ? undefined : 14 + depth * 14 }}
        onClick={() => onSelect(node)}
        tabIndex={0}
        onKeyDown={(e) => e.key === "Enter" && onSelect(node)}
        title={node.title || "无标题"}
      >
        {hasChildren && !collapsed ? (
          <button
            className={styles.chevron}
            aria-label={folded ? "展开" : "折叠"}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(node.id);
            }}
          >
            <ChevronIcon open={!folded} />
          </button>
        ) : node.type === "collection" ? (
          <CollectionIcon className={styles.navIcon} />
        ) : (
          <DocIcon className={styles.navIcon} />
        )}
        {!collapsed && <span className={styles.navText}>{node.title || "无标题"}</span>}
        {!collapsed && (
          <button
            className={styles.rowDelete}
            aria-label={`删除「${node.title || "无标题"}」`}
            title="删除"
            onClick={(e) => {
              e.stopPropagation();
              onDelete(node);
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <TrashIcon />
          </button>
        )}
      </li>
      {hasChildren && !folded &&
        children.map((child) => (
          <TreeRow
            key={child.node.id}
            entry={child}
            depth={depth + 1}
            collapsed={collapsed}
            collapsedFolders={collapsedFolders}
            activeId={activeId}
            onToggle={onToggle}
            onSelect={onSelect}
            onDelete={onDelete}
          />
        ))}
    </>
  );
}

/* ── 内联 SVG 图标（Lucide 风格） ── */
function ImportIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 5 17 10" /><line x1="12" y1="5" x2="12" y2="16" />
    </svg>
  );
}

function ExportIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function VaultIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="4" y1="6" x2="20" y2="6" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="18" x2="20" y2="18" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function CollapseIcon({ collapsed }: { collapsed: boolean }) {
  return collapsed ? (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
    </svg>
  ) : (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
    </svg>
  );
}

function DocIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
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
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.5" y2="16.5" />
    </svg>
  );
}

function HomeIcon() {
  return (
    <svg className={styles.navIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 11 12 3l9 8" /><path d="M5 10v10h14V10" />
    </svg>
  );
}

function InboxIcon() {
  return (
    <svg className={styles.navIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </svg>
  );
}

function LogoutIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6M14 11v6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ transform: open ? "rotate(90deg)" : "none" }}>
      <polyline points="9 6 15 12 9 18" />
    </svg>
  );
}
