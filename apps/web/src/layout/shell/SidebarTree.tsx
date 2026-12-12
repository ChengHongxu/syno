import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, DragEvent, MutableRefObject } from "react";
import { StarIcon } from "../../components/icons.tsx";
import { readPageFavorite, readPageIcon } from "../../lib/page-identity.ts";
import styles from "../Shell.module.css";
import {
  ChevronIcon,
  CollectionIcon,
  DocIcon,
  MoreIcon,
  NestedDocIcon,
  PlusIcon,
  SearchIcon,
} from "./icons.tsx";
import {
  SIDEBAR_CHILD_LIMIT,
  SIDEBAR_ROOT_LIMIT,
  buildTree,
  filterSidebarNodes,
  getAncestorIds,
  limitTreeEntries,
  type DropTarget,
  type DropZone,
  type NavNode,
  type RowMenuState,
  type TreeEntry,
} from "./types.ts";

export interface SidebarTreeProps {
  collapsed: boolean;
  sidebarNodes: NavNode[];
  sidebarNodesById: ReadonlyMap<string, NavNode>;
  favoriteNodes: NavNode[];
  activeId: string | null;
  sidebarFocusPath: ReadonlySet<string>;
  creating: boolean;
  canCreate: boolean;
  expandedFolders: ReadonlySet<string>;
  rowMenu: RowMenuState | null;
  onRowMenu: (menu: RowMenuState | null) => void;
  onToggleFolder: (id: string) => void;
  onOpenById: (id: string) => void;
  onOpenAllPages: () => void;
  onCreateDoc: () => void;
  onCreateChild: (node: NavNode) => void;
  onToggleFavorite: (nodeId: string) => void;
  onCopyLink: (nodeId: string) => void;
  onDuplicate: (nodeId: string) => void;
  onMoveModal: (node: NavNode) => void;
  onMoveNode: (
    nodeId: string,
    opts: {
      parentId?: string | null;
      spaceId?: string;
      beforeId?: string | null;
      afterId?: string | null;
    },
  ) => void;
  onDelete: (node: NavNode) => void;
  onRename: (node: NavNode, title: string) => void;
  onNavHoverPrefetch: (e: { target: EventTarget | null }) => void;
  onCancelNavHoverPrefetch: () => void;
}

const SidebarTree = memo(function SidebarTree({
  collapsed,
  sidebarNodes,
  sidebarNodesById,
  favoriteNodes,
  activeId,
  sidebarFocusPath,
  creating,
  canCreate,
  expandedFolders,
  rowMenu,
  onRowMenu,
  onToggleFolder,
  onOpenById,
  onOpenAllPages,
  onCreateDoc,
  onCreateChild,
  onToggleFavorite,
  onCopyLink,
  onDuplicate,
  onMoveModal,
  onMoveNode,
  onDelete,
  onRename,
  onNavHoverPrefetch,
  onCancelNavHoverPrefetch,
}: SidebarTreeProps) {
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const previousActiveId = useRef(activeId);
  const [dragNodeId, setDragNodeId] = useState<string | null>(null);
  const dragNodeIdRef = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const onDragStart = useCallback((id: string) => { dragNodeIdRef.current = id; setDragNodeId(id); onRowMenu(null); }, [onRowMenu]);
  const onDragOver = useCallback((id: string, zone: DropZone) => {
    setDropTarget((prev) => (prev?.nodeId === id && prev.zone === zone ? prev : { nodeId: id, zone }));
  }, []);
  const onDragLeave = useCallback((id: string) => { setDropTarget((prev) => (prev?.nodeId === id ? null : prev)); }, []);
  const onDrop = useCallback(
    (draggedId: string, target: NavNode, zone: DropZone) => {
      dragNodeIdRef.current = null;
      setDragNodeId(null);
      setDropTarget(null);
      onMoveNode(
        draggedId,
        zone === "inside"
          ? { parentId: target.id, spaceId: target.spaceId }
          : { parentId: target.parentId ?? null, spaceId: target.spaceId, ...(zone === "before" ? { beforeId: target.id } : { afterId: target.id }) },
      );
    },
    [onMoveNode],
  );
  const onDragEnd = useCallback(() => { dragNodeIdRef.current = null; setDragNodeId(null); setDropTarget(null); }, []);
  const onSelectRow = useCallback((n: NavNode) => onOpenById(n.id), [onOpenById]);
  const onFavRow = useCallback((n: NavNode) => onToggleFavorite(n.id), [onToggleFavorite]);
  const onCopyRow = useCallback((n: NavNode) => onCopyLink(n.id), [onCopyLink]);
  const onDupRow = useCallback((n: NavNode) => onDuplicate(n.id), [onDuplicate]);

  const normalizedFilter = filterQuery.trim().toLocaleLowerCase();
  const isFiltering = Boolean(normalizedFilter);
  const filteredNodes = useMemo(
    () => filterSidebarNodes(sidebarNodes, sidebarNodesById, normalizedFilter),
    [sidebarNodes, sidebarNodesById, normalizedFilter],
  );
  const tree = useMemo(() => buildTree(filteredNodes), [filteredNodes]);
  const visibleRootTree = limitTreeEntries(tree, SIDEBAR_ROOT_LIMIT, sidebarFocusPath, isFiltering);

  useEffect(() => {
    const activeChanged = previousActiveId.current !== activeId;
    previousActiveId.current = activeId;
    // 从搜索跳转或新建子页时，让被筛选隐藏的当前页重新可见。
    if (activeChanged && activeId && isFiltering && !filteredNodes.some((node) => node.id === activeId)) {
      setFilterQuery("");
      setFilterOpen(false);
    }
  }, [activeId, filteredNodes, isFiltering]);

  if (collapsed) return null;

  return (
    <>
      {favoriteNodes.length > 0 && (
        <div className={styles.navSection} data-testid="sidebar-favorites">
          <p className={styles.navLabel}>收藏夹</p>
          <ul className={styles.navList} aria-label="收藏夹">
            {favoriteNodes.map((fav) => {
              const favIcon = readPageIcon(fav.props);
              return (
                <li
                  key={fav.id}
                  className={styles.navItem}
                  data-active={activeId === fav.id ? "true" : undefined}
                  title={fav.title || "无标题"}
                  data-fav-node-id={fav.id}
                >
                  <button
                    type="button"
                    className={styles.navRowBtn}
                    aria-current={activeId === fav.id ? "page" : undefined}
                    onClick={() => onOpenById(fav.id)}
                    aria-label={fav.title || "无标题"}
                  >
                    {favIcon ? (
                      <span className={styles.navEmoji} aria-hidden>{favIcon}</span>
                    ) : fav.type === "collection" ? (
                      <CollectionIcon className={styles.navIcon} />
                    ) : (
                      <DocIcon className={styles.navIcon} />
                    )}
                    <span className={styles.navText}>{fav.title || "无标题"}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.rowAction}
                    aria-label={`取消收藏「${fav.title || "无标题"}」`}
                    title="取消收藏"
                    data-testid="fav-unstar-btn"
                    onClick={() => onToggleFavorite(fav.id)}
                  >
                    <StarIcon filled size={16} className={styles.favStarIcon} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className={styles.navSection} style={{ flex: 1 }}>
        <div className={styles.navLabelRow}>
          <p className={styles.navLabel}>空间</p>
          <div className={styles.navLabelActions}>
            <button
              type="button"
              className={styles.navLabelAction}
              aria-label={filterOpen ? "收起页面筛选" : "筛选当前空间页面"}
              aria-expanded={filterOpen}
              title="筛选当前空间页面"
              data-testid="space-filter-toggle"
              onClick={() => {
                setFilterOpen((open) => !open);
                if (filterOpen) setFilterQuery("");
              }}
            >
              <SearchIcon />
            </button>
            <button
              type="button"
              className={styles.navLabelAction}
              aria-label="在当前空间新建空白文档"
              title="新建空白文档"
              data-testid="space-create-doc-btn"
              disabled={creating || !canCreate}
              onClick={onCreateDoc}
            >
              <PlusIcon />
            </button>
          </div>
        </div>
        {filterOpen && (
          <div className={styles.treeFilterRow}>
            <SearchIcon />
            <input
              className={styles.treeFilterInput}
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  setFilterQuery("");
                  setFilterOpen(false);
                }
              }}
              placeholder="按标题筛选当前空间"
              aria-label="按标题筛选当前空间页面"
              autoFocus
            />
            {filterQuery && (
              <button
                type="button"
                className={styles.treeFilterClear}
                onClick={() => setFilterQuery("")}
                aria-label="清空筛选"
              >
                清除
              </button>
            )}
          </div>
        )}
        <ul
          className={styles.navList}
          aria-label="文档列表"
          onPointerOver={onNavHoverPrefetch}
          onPointerLeave={onCancelNavHoverPrefetch}
          onFocus={onNavHoverPrefetch}
        >
          {tree.length === 0 ? (
            <li className={styles.navEmpty}>
              {normalizedFilter ? "没有匹配的页面" : "暂无文档"}
            </li>
          ) : (
            visibleRootTree.map((entry) => (
              <TreeRow
                key={entry.node.id}
                entry={entry}
                depth={0}
                expandedFolders={expandedFolders}
                isFiltering={isFiltering}
                activeId={activeId}
                sidebarFocusPath={sidebarFocusPath}
                sidebarNodesById={sidebarNodesById}
                dragNodeId={dragNodeId}
                dragNodeIdRef={dragNodeIdRef}
                dropTarget={dropTarget}
                onDragStartNode={onDragStart}
                onDragOverNode={onDragOver}
                onDragLeaveNode={onDragLeave}
                onDropNode={onDrop}
                onDragEndNode={onDragEnd}
                onToggle={onToggleFolder}
                onSelect={onSelectRow}
                onCreateChild={onCreateChild}
                onToggleFavorite={onFavRow}
                onCopyLink={onCopyRow}
                onDuplicate={onDupRow}
                onMoveModal={onMoveModal}
                onDelete={onDelete}
                onRename={onRename}
                rowMenu={rowMenu}
                onRowMenu={onRowMenu}
              />
            ))
          )}
        </ul>
        {visibleRootTree.length < tree.length && (
          <button
            type="button"
            className={styles.treeMoreBtn}
            data-testid="sidebar-open-all-pages"
            onClick={onOpenAllPages}
          >
            <MoreIcon />
            <span>查看全部 {sidebarNodes.length} 个页面…</span>
          </button>
        )}
      </div>
    </>
  );
});

export default SidebarTree;

interface TreeRowProps {
  entry: TreeEntry;
  depth: number;
  expandedFolders: ReadonlySet<string>;
  isFiltering: boolean;
  activeId: string | null;
  sidebarFocusPath: ReadonlySet<string>;
  sidebarNodesById: ReadonlyMap<string, NavNode>;
  dragNodeId: string | null;
  dragNodeIdRef: MutableRefObject<string | null>;
  dropTarget: DropTarget | null;
  onDragStartNode: (id: string) => void;
  onDragOverNode: (targetId: string, zone: DropZone) => void;
  onDragLeaveNode: (targetId: string) => void;
  onDropNode: (draggedId: string, targetNode: NavNode, zone: DropZone) => void;
  onDragEndNode: () => void;
  onToggle: (id: string) => void;
  onSelect: (node: NavNode) => void;
  onCreateChild: (node: NavNode) => void;
  onToggleFavorite: (node: NavNode) => void;
  onCopyLink: (node: NavNode) => void;
  onDuplicate: (node: NavNode) => void;
  onMoveModal: (node: NavNode) => void;
  onDelete: (node: NavNode) => void;
  onRename: (node: NavNode, title: string) => void;
  rowMenu: RowMenuState | null;
  onRowMenu: (menu: RowMenuState | null) => void;
}

const TreeRow = memo(function TreeRow({
  entry,
  depth,
  expandedFolders,
  isFiltering,
  activeId,
  sidebarFocusPath,
  sidebarNodesById,
  dragNodeId,
  dragNodeIdRef,
  dropTarget,
  onDragStartNode,
  onDragOverNode,
  onDragLeaveNode,
  onDropNode,
  onDragEndNode,
  onToggle,
  onSelect,
  onCreateChild,
  onToggleFavorite,
  onCopyLink,
  onDuplicate,
  onMoveModal,
  onDelete,
  onRename,
  rowMenu,
  onRowMenu,
}: TreeRowProps) {
  const { node, children } = entry;
  const hasChildren = children.length > 0;
  const folded = hasChildren && !isFiltering && !expandedFolders.has(node.id);
  const [showAllChildren, setShowAllChildren] = useState(false);
  const visibleChildren = limitTreeEntries(children, SIDEBAR_CHILD_LIMIT, sidebarFocusPath, isFiltering || showAllChildren);
  const hiddenChildCount = children.length - visibleChildren.length;
  const canDrop = (draggedId: string) =>
    draggedId !== node.id && !getAncestorIds(sidebarNodesById, node.id).includes(draggedId);
  const menuOpen = rowMenu?.nodeId === node.id;
  const rowRef = useRef<HTMLLIElement>(null);
  const [menuPlaceTop, setMenuPlaceTop] = useState(false);
  const customIcon = readPageIcon(node.props);
  const isFav = readPageFavorite(node.props);
  const activeDropZone = dropTarget?.nodeId === node.id ? dropTarget.zone : undefined;
  const isActive = activeId === node.id;

  useEffect(() => {
    if (!isActive) return;
    rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [isActive]);

  useEffect(() => {
    if (!menuOpen) {
      setMenuPlaceTop(false);
      return;
    }
    const rect = rowRef.current?.getBoundingClientRect();
    if (rect) {
      const spaceBelow = window.innerHeight - rect.bottom;
      setMenuPlaceTop(spaceBelow < 280 && rect.top > 240);
    }
    const close = (e: MouseEvent) => {
      if (rowRef.current && !rowRef.current.contains(e.target as Node)) onRowMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onRowMenu(null); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, onRowMenu]);

  const computeZone = (e: DragEvent<HTMLLIElement>): DropZone => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    if (ratio < 0.25) return "before";
    if (ratio > 0.75) return "after";
    return "inside";
  };

  const renderNodeIcon = () =>
    customIcon ? (
      <span className={styles.navEmoji} aria-hidden>{customIcon}</span>
    ) : node.type === "collection" ? (
      <CollectionIcon className={styles.navIcon} />
    ) : hasChildren ? (
      <NestedDocIcon className={`${styles.navIcon} ${styles.parentDocIcon}`} />
    ) : (
      <DocIcon className={styles.navIcon} />
    );

  return (
    <>
      <li
        ref={rowRef}
        data-active={isActive ? "true" : undefined}
        className={`${styles.navItem} ${styles.treeRow}`}
        style={{ "--tree-depth": depth, position: "relative" } as CSSProperties}
        draggable={!(menuOpen && rowMenu?.renaming)}
        data-dragging={dragNodeId === node.id ? "true" : undefined}
        data-drop-zone={activeDropZone}
        data-depth={depth}
        data-parent-id={node.parentId ?? ""}
        data-has-children={hasChildren ? "true" : undefined}
        data-folded={folded ? "true" : undefined}
        data-menu-open={menuOpen ? "true" : undefined}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", node.id);
          onDragStartNode(node.id);
        }}
        onDragOver={(e) => {
          const draggedId = dragNodeIdRef.current || e.dataTransfer.getData("text/plain");
          if (!draggedId || !canDrop(draggedId)) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          onDragOverNode(node.id, computeZone(e));
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          onDragLeaveNode(node.id);
        }}
        onDrop={(e) => {
          const draggedId = dragNodeIdRef.current || e.dataTransfer.getData("text/plain");
          if (!draggedId || !canDrop(draggedId)) {
            onDragEndNode();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          const zone = activeDropZone ?? computeZone(e);
          onDropNode(draggedId, node, zone);
        }}
        onDragEnd={onDragEndNode}
        title={node.title || "无标题"}
        data-node-id={node.id}
        data-node-type={node.type ?? "doc"}
      >
        {hasChildren ? (
          <button
            type="button"
            className={styles.chevron}
            aria-expanded={!folded}
            disabled={isFiltering}
            aria-label={folded ? `展开「${node.title || "无标题"}」` : `折叠「${node.title || "无标题"}」`}
            data-folded={folded ? "true" : undefined}
            data-testid={`tree-toggle-${node.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(node.id);
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <ChevronIcon open={!folded} />
          </button>
        ) : (
          <span className={styles.chevronSpacer} aria-hidden="true" />
        )}
        <button
          type="button"
          className={styles.navRowBtn}
          aria-current={isActive ? "page" : undefined}
          onClick={() => onSelect(node)}
          onKeyDown={(e) => {
            if (isFiltering || e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowRight" && hasChildren && folded) {
              e.preventDefault();
              onToggle(node.id);
            } else if (e.key === "ArrowLeft" && hasChildren && !folded) {
              e.preventDefault();
              onToggle(node.id);
            }
          }}
          aria-label={node.title || "无标题"}
        >
          {renderNodeIcon()}
          <span className={styles.navText}>{node.title || "无标题"}</span>
        </button>
        {folded && (
          <span
            className={styles.childCount}
            data-testid={`tree-count-${node.id}`}
            title={`包含 ${children.length} 个子页面`}
            aria-label={`包含 ${children.length} 个子页面`}
          >
            {children.length}
          </span>
        )}
        <span className={styles.rowActions}>
          {node.type !== "record" && (
            <button
              type="button"
              className={`${styles.rowAction} ${styles.rowActionCreate}`}
              aria-label={`在「${node.title || "无标题"}」下新建子页面`}
              title="新建子页面"
              onClick={(e) => {
                e.stopPropagation();
                onCreateChild(node);
              }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <PlusIcon />
            </button>
          )}
          <button
            type="button"
            className={`${styles.rowAction} ${styles.rowActionMore}`}
            aria-label={`「${node.title || "无标题"}」的更多操作`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="更多操作"
            data-testid={`tree-row-more-${node.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onRowMenu(menuOpen ? null : { nodeId: node.id, renaming: false });
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <MoreIcon />
          </button>
        </span>
        {menuOpen && (
          <div
            className={styles.rowMenu}
            role="menu"
            data-testid="tree-row-menu"
            data-placement={menuPlaceTop ? "top" : undefined}
            onClick={(e) => e.stopPropagation()}
          >
            {rowMenu.renaming ? (
              <input
                id={`sidebar-rename-${node.id}`}
                name="nodeRename"
                autoFocus
                defaultValue={node.title}
                aria-label="新标题"
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    onRename(node, e.currentTarget.value);
                    onRowMenu(null);
                  }
                }}
              />
            ) : (
              <>
                {node.type !== "record" && (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    data-testid="tree-menu-create-child"
                    onClick={() => { onRowMenu(null); onCreateChild(node); }}
                  >
                    新建子页面
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-testid="tree-menu-rename"
                  onClick={() => onRowMenu({ nodeId: node.id, renaming: true })}
                >
                  重命名
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-testid="tree-menu-favorite"
                  onClick={() => { onRowMenu(null); onToggleFavorite(node); }}
                >
                  {isFav ? "取消收藏" : "收藏"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-testid="tree-menu-copy-link"
                  onClick={() => { onRowMenu(null); onCopyLink(node); }}
                >
                  复制链接
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-testid="tree-menu-duplicate"
                  onClick={() => { onRowMenu(null); onDuplicate(node); }}
                >
                  创建副本
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-testid="tree-menu-move"
                  onClick={() => { onRowMenu(null); onMoveModal(node); }}
                >
                  移动到…
                </button>
                <div className={styles.menuDivider} role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className={`${styles.menuItem} ${styles.menuItemDanger}`}
                  data-testid="tree-menu-trash"
                  onClick={() => { onRowMenu(null); onDelete(node); }}
                >
                  移至回收站
                </button>
              </>
            )}
          </div>
        )}
      </li>
      {hasChildren && !folded && (
        <>
          {visibleChildren.map((child) => (
            <TreeRow
              key={child.node.id}
              entry={child}
              depth={depth + 1}
              expandedFolders={expandedFolders}
              isFiltering={isFiltering}
              activeId={activeId}
              sidebarFocusPath={sidebarFocusPath}
              sidebarNodesById={sidebarNodesById}
              dragNodeId={dragNodeId}
              dragNodeIdRef={dragNodeIdRef}
              dropTarget={dropTarget}
              onDragStartNode={onDragStartNode}
              onDragOverNode={onDragOverNode}
              onDragLeaveNode={onDragLeaveNode}
              onDropNode={onDropNode}
              onDragEndNode={onDragEndNode}
              onToggle={onToggle}
              onSelect={onSelect}
              onCreateChild={onCreateChild}
              onToggleFavorite={onToggleFavorite}
              onCopyLink={onCopyLink}
              onDuplicate={onDuplicate}
              onMoveModal={onMoveModal}
              onDelete={onDelete}
              onRename={onRename}
              rowMenu={rowMenu}
              onRowMenu={onRowMenu}
            />
          ))}
          {!isFiltering && (hiddenChildCount > 0 || (showAllChildren && children.length > SIDEBAR_CHILD_LIMIT)) && (
            <li className={styles.treeMoreLi} role="presentation">
              <button
                type="button"
                className={styles.treeMoreBtn}
                style={{ "--tree-depth": depth + 1 } as CSSProperties}
                data-testid={`sidebar-children-toggle-${node.id}`}
                onClick={() => setShowAllChildren((v) => !v)}
              >
                <span>{showAllChildren ? "收起列表" : `显示更多 (${hiddenChildCount})`}</span>
              </button>
            </li>
          )}
        </>
      )}
    </>
  );
});
