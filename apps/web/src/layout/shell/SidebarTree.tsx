import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FormEvent } from "react";
import { DropdownMenu, MenuItem, MenuSeparator } from "@syno/ui";
import { CopyIcon, EditIcon, FileAttachIcon, LinkIcon, PageLinkIcon, SettingsIcon, StarIcon, TemplateIcon, TrashIcon } from "../../components/icons.tsx";
import { readPageFavorite, readPageIcon } from "../../lib/page-identity.ts";
import { AppLink } from "../../router/AppLink.tsx";
import styles from "../Shell.module.css";
import { groupNodesBySpace } from "../space-scope.ts";
import { ChevronIcon, CollectionIcon, DocIcon, MoreIcon, PlusIcon, SearchIcon } from "./icons.tsx";
import { pageRoute } from "./routes.ts";
import {
  buildTree, filterSidebarNodes, limitTreeEntries, navNodeTooltip, resolveTreeFocus,
  SIDEBAR_CHILD_LIMIT, SIDEBAR_ROOT_LIMIT, type TreeEntry,
} from "./sidebar-tree.ts";
import { displayNavTitle, getAncestorIds, type DropTarget, type DropZone, type NavNode, type SpaceRow } from "./types.ts";

type MoveOptions = { parentId: string | null; spaceId: string; beforeId?: string; afterId?: string };

export interface SidebarTreeProps {
  spaces: SpaceRow[];
  defaultSpaceId: string | null;
  nodes: NavNode[];
  nodesById: ReadonlyMap<string, NavNode>;
  activeId: string | null;
  activeSpaceId?: string;
  sidebarFocusPath: ReadonlySet<string>;
  creating: boolean;
  importing: boolean;
  treeReady: boolean;
  expandedFolders: ReadonlySet<string>;
  onToggleFolder: (id: string) => void;
  onNavigate: () => void;
  onOpenSettings: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  onCreateSpace: (name: string) => Promise<void>;
  onCreateDoc: (spaceId: string) => void;
  onCreateCollection: (spaceId: string) => void;
  onCreateFromTemplate: (spaceId: string) => void;
  onImportMarkdown: (spaceId: string) => void;
  onCreateChild: (node: NavNode) => void;
  onToggleFavorite: (nodeId: string) => void;
  onCopyLink: (nodeId: string) => void;
  onDuplicate: (nodeId: string) => void;
  onMoveModal: (node: NavNode) => void;
  onMoveNode: (nodeId: string, options: MoveOptions) => void;
  onDelete: (node: NavNode) => void;
  onRename: (node: NavNode, title: string) => void;
  onNavHoverPrefetch: (e: { target: EventTarget | null }) => void;
  onCancelNavHoverPrefetch: () => void;
}

const SPACE_LIMIT = 8;
const EXPANSION_KEY = "syno.sidebar.spaces";
const NO_NODES: NavNode[] = [];

function readSpaceExpansion(): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(EXPANSION_KEY) ?? "{}");
    if (saved && typeof saved === "object") return Object.fromEntries(Object.entries(saved).filter(([, open]) => typeof open === "boolean"));
  } catch { /* unavailable storage */ }
  return {};
}

function NodeIcon({ node }: { node: NavNode }) {
  const icon = readPageIcon(node.props);
  return icon ? <span className={styles.navEmoji} aria-hidden>{icon}</span>
    : node.type === "collection" ? <CollectionIcon className={styles.navIcon} />
    : <DocIcon className={styles.navIcon} />;
}

export default function SidebarTree(props: SidebarTreeProps) {
  const { spaces, nodes, nodesById, defaultSpaceId, activeId, activeSpaceId, onMoveNode } = props;
  const [openSpaces, setOpenSpaces] = useState(readSpaceExpansion);
  const [more, setMore] = useState(false);
  const [adding, setAdding] = useState(false);
  const [savingSpace, setSavingSpace] = useState(false);
  const [spaceError, setSpaceError] = useState("");
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const groups = useMemo(() => groupNodesBySpace(nodes, defaultSpaceId), [nodes, defaultSpaceId]);
  const names = useMemo(() => new Map(spaces.map(({ name, id }) => [id, name])), [spaces]);
  const favorites = useMemo(() => nodes.filter((node) => {
    const spaceId = node.spaceId ?? defaultSpaceId;
    return spaceId && names.has(spaceId) && readPageFavorite(node.props);
  }), [defaultSpaceId, names, nodes]);
  const favoriteActive = favorites.some(({ id }) => id === activeId);
  const focus = resolveTreeFocus(activeId, props.sidebarFocusPath, favoriteActive);
  const favoritesRef = useRef<HTMLElement>(null);
  const favoriteFocusSource = useRef<{ id: string; row: HTMLLIElement } | null>(null);

  useLayoutEffect(() => {
    const source = favoriteFocusSource.current;
    if (!source || (source.id === activeId && !favoriteActive)) return;
    favoriteFocusSource.current = null;
    if (source.id === activeId && !source.row.isConnected && document.activeElement === document.body) {
      favoritesRef.current?.querySelector<HTMLAnchorElement>('a[aria-current="page"]')?.focus();
    }
  }, [activeId, favoriteActive]);

  const initialSpace = useRef(false);
  useEffect(() => {
    const id = activeSpaceId ?? defaultSpaceId;
    if (!id || initialSpace.current) return;
    initialSpace.current = true;
    setOpenSpaces((current) => current[id] === undefined ? { ...current, [id]: true } : current);
  }, [activeSpaceId, defaultSpaceId]);

  const previousPage = useRef(activeId);
  useEffect(() => {
    if (!activeSpaceId) return;
    if (activeId !== previousPage.current) {
      setOpenSpaces((current) => ({ ...current, [activeSpaceId]: true }));
    }
    previousPage.current = activeId;
    if (spaces.findIndex(({ id }) => id === activeSpaceId) >= SPACE_LIMIT) setMore(true);
  }, [activeId, activeSpaceId, spaces]);
  useEffect(() => {
    try { localStorage.setItem(EXPANSION_KEY, JSON.stringify(openSpaces)); } catch { /* unavailable storage */ }
  }, [openSpaces]);

  async function createSpace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (!name || savingSpace) return;
    setSavingSpace(true);
    setSpaceError("");
    try {
      await props.onCreateSpace(name);
      setAdding(false);
    } catch (error) {
      setSpaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingSpace(false);
    }
  }

  const clearDrag = () => { setDragId(null); setDropTarget(null); };
  const handlers: TreeInteractions = {
    dragId, dropTarget, renameId, setRenameId, clearDrag,
    toggleFavorite(id, keyboardRow) {
      if (keyboardRow && id === activeId && !favoriteActive) favoriteFocusSource.current = { id, row: keyboardRow };
      props.onToggleFavorite(id);
    },
    startDrag(event, id) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
      setDragId(id);
    },
    markDrop(event, id, zone) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setDropTarget((current) => current?.nodeId === id && current.zone === zone ? current : { nodeId: id, zone });
    },
    leaveDrop(event, id) {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setDropTarget((current) => current?.nodeId === id ? null : current);
      }
    },
    move(event, options) {
      if (!dragId) return;
      event.preventDefault();
      clearDrag();
      onMoveNode(dragId, options);
    },
  };

  return (
    <>
      {favorites.length > 0 && (
        <section ref={favoritesRef} className={styles.navSection} aria-label="收藏夹" data-testid="sidebar-favorites">
          <h2 className={styles.navLabel}>收藏夹</h2>
          <ul className={styles.navList} onPointerOver={props.onNavHoverPrefetch} onPointerLeave={props.onCancelNavHoverPrefetch} onFocus={props.onNavHoverPrefetch}>
            {favorites.map((node) => {
              const title = displayNavTitle(node);
              const name = names.get(node.spaceId ?? defaultSpaceId ?? "");
              return (
                <li key={node.id} className={`${styles.navItem} ${styles.treeRow}`} data-active={activeId === node.id || undefined}
                  data-node-id={node.id} data-fav-node-id={node.id}>
                  <span className={styles.chevronSpacer} aria-hidden />
                  <AppLink className={styles.navRowBtn} aria-current={activeId === node.id ? "page" : undefined}
                    to={pageRoute(node)} title={navNodeTooltip(node, title, nodesById)} onClick={props.onNavigate}>
                    <NodeIcon node={node} /><span className={styles.navText}>{title}</span>
                  </AppLink>
                  {spaces.length > 1 && name && <span className={styles.spaceTag} title={name}>{name}</span>}
                  <button type="button" className={styles.rowAction} aria-label={`取消收藏「${title}」`}
                    title="取消收藏" data-testid="fav-unstar-btn" onClick={() => props.onToggleFavorite(node.id)}>
                    <StarIcon filled className={styles.favStarIcon} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <section className={styles.navSection} aria-label="空间">
        <div className={styles.navLabelRow}>
          <h2 className={styles.navLabel}>空间</h2>
          <button type="button" className={styles.navLabelAction} onClick={() => setAdding(!adding)}
            aria-label="新建空间" title="新建空间" aria-expanded={adding} data-testid="sidebar-create-space">
            <PlusIcon />
          </button>
        </div>
        {adding && <form className={styles.treeFilterRow} onSubmit={(event) => void createSpace(event)}>
          <input autoFocus required name="name" className={styles.treeFilterInput} placeholder="空间名称" aria-label="空间名称" />
          <button type="submit" className={styles.treeFilterClear} disabled={savingSpace}>创建</button>
        </form>}
        {adding && spaceError && <p className={styles.navEmpty} role="alert">{spaceError}</p>}
        {spaces.slice(0, more ? undefined : SPACE_LIMIT).map((space) => {
          const open = openSpaces[space.id] ?? false;
          return <SpaceSection key={space.id} space={space} open={open} group={groups.get(space.id) ?? NO_NODES}
            onToggle={() => setOpenSpaces((current) => ({ ...current, [space.id]: !open }))}
            props={props} drag={handlers} focus={focus} />;
        })}
        {spaces.length > SPACE_LIMIT && <button type="button" className={styles.treeMoreBtn}
          aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? "收起更多空间" : `更多空间 (${spaces.length - SPACE_LIMIT})`}
        </button>}
      </section>
    </>
  );
}

interface TreeInteractions {
  dragId: string | null;
  dropTarget: DropTarget | null;
  renameId: string | null;
  setRenameId: (id: string | null) => void;
  toggleFavorite: (id: string, keyboardRow: HTMLLIElement | null) => void;
  startDrag: (event: DragEvent, id: string) => void;
  markDrop: (event: DragEvent, id: string, zone: DropZone) => void;
  leaveDrop: (event: DragEvent, id: string) => void;
  move: (event: DragEvent, options: MoveOptions) => void;
  clearDrag: () => void;
}

function SpaceSection({ space, open, group, onToggle, props, drag, focus }: {
  space: SpaceRow; open: boolean; group: NavNode[]; onToggle: () => void;
  props: SidebarTreeProps; drag: TreeInteractions; focus: RowContext["focus"];
}) {
  const [query, setQuery] = useState<string | null>(null);
  const filter = query?.trim().toLocaleLowerCase() ?? "";
  const nodesById = useMemo(() => new Map(group.map((node) => [node.id, node])), [group]);
  const tree = useMemo(() => open ? buildTree(filterSidebarNodes(group, nodesById, filter)) : [], [group, nodesById, filter, open]);
  const dropId = `space:${space.id}`;
  const closeFilter = () => setQuery(null);
  return (
    <div className={styles.spaceSection} data-space-id={space.id}>
      <div className={`${styles.navItem} ${styles.treeRow} ${styles.spaceRow}`}
        data-drop-zone={drag.dropTarget?.nodeId === dropId ? "inside" : undefined}
        onDragOver={(event) => { if (drag.dragId) drag.markDrop(event, dropId, "inside"); }}
        onDragLeave={(event) => drag.leaveDrop(event, dropId)}
        onDrop={(event) => {
          if (!open && drag.dragId) onToggle();
          drag.move(event, { spaceId: space.id, parentId: null });
        }}>
        <button type="button" className={`${styles.navRowBtn} ${styles.spaceToggle}`} title={space.name}
          aria-expanded={open} onClick={() => { closeFilter(); onToggle(); }}>
          <span className={styles.chevronSpacer}><ChevronIcon open={open} /></span>
          <span className={styles.workspaceBadge} aria-hidden>{space.icon || Array.from(space.name)[0]?.toUpperCase()}</span>
          <span className={styles.navText}>{space.name}</span>
        </button>
        <div className={styles.spaceActions}>
          <button type="button" className={styles.navLabelAction} aria-expanded={query !== null && open}
            title="筛选当前空间" aria-label={`筛选「${space.name}」`} data-testid="space-filter-toggle"
            onClick={() => {
              if (!open) onToggle();
              setQuery((value) => value === null ? "" : null);
            }}><SearchIcon /></button>
          <DropdownMenu trigger={<PlusIcon />} triggerProps={{
            className: styles.compactMenuTrigger, variant: "ghost", size: "sm", title: "新建", "aria-label": `在「${space.name}」新建`,
          }}>
            <MenuItem icon={<DocIcon />} disabled={props.creating} onClick={() => props.onCreateDoc(space.id)}>新建文档</MenuItem>
            <MenuItem icon={<CollectionIcon />} disabled={props.creating} onClick={() => props.onCreateCollection(space.id)}>新建数据库</MenuItem>
            <MenuItem icon={<TemplateIcon />} onClick={() => props.onCreateFromTemplate(space.id)}>从模板新建</MenuItem>
            <MenuSeparator />
            <MenuItem icon={<FileAttachIcon />} disabled={props.importing} onClick={() => props.onImportMarkdown(space.id)}>导入 Markdown</MenuItem>
          </DropdownMenu>
          <AppLink to={{ kind: "spaceSettings", spaceId: space.id }} className={styles.navLabelAction}
            onClick={props.onOpenSettings} aria-label={`「${space.name}」空间设置`} title="空间设置"><SettingsIcon /></AppLink>
        </div>
      </div>
      {open && <>
        {query !== null && <div className={styles.treeFilterRow}>
          <SearchIcon /><input className={styles.treeFilterInput} autoFocus value={query}
            placeholder="按标题筛选" aria-label={`按标题筛选「${space.name}」`}
            onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); closeFilter(); }
            }} />
          <button type="button" className={styles.treeFilterClear} onClick={closeFilter}>关闭</button>
        </div>}
        <ul className={styles.navList} aria-label={`${space.name}的页面`}
          onPointerOver={props.onNavHoverPrefetch} onPointerLeave={props.onCancelNavHoverPrefetch} onFocus={props.onNavHoverPrefetch}>
          {tree.length ? <TreeRows entries={tree} depth={0} shared={{ space, props, drag, nodesById, filtering: Boolean(filter), focus }} />
            : <li className={styles.navEmpty}>{!props.treeReady ? "正在加载页面…" : filter ? "没有匹配的页面" : "暂无文档"}</li>}
        </ul>
      </>}
    </div>
  );
}

interface RowContext {
  space: SpaceRow;
  props: SidebarTreeProps;
  drag: TreeInteractions;
  nodesById: ReadonlyMap<string, NavNode>;
  filtering: boolean;
  focus: ReturnType<typeof resolveTreeFocus>;
}

function TreeRows({ entries, depth, shared }: { entries: TreeEntry[]; depth: number; shared: RowContext }) {
  const [showAll, setShowAll] = useState(false);
  const limit = depth === 0 ? SIDEBAR_ROOT_LIMIT : SIDEBAR_CHILD_LIMIT;
  const visible = limitTreeEntries(entries, limit, shared.focus.path, showAll || shared.filtering);
  const hidden = entries.length - visible.length;
  return <>
    {visible.map((entry) => <TreeRow key={entry.node.id} entry={entry} depth={depth} shared={shared} />)}
    {!shared.filtering && (hidden > 0 || (showAll && entries.length > limit)) && (
      <li className={styles.treeMoreLi}><button type="button" className={styles.treeMoreBtn}
        style={{ "--tree-depth": depth } as CSSProperties} aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
        {showAll ? "收起列表" : `显示更多 (${hidden})`}
      </button></li>
    )}
  </>;
}

function zoneFor(event: DragEvent) {
  const { top, height } = event.currentTarget.getBoundingClientRect();
  const ratio = (event.clientY - top) / height;
  return ratio < 0.25 ? "before" : ratio > 0.75 ? "after" : "inside";
}

function TreeRow({ entry: { node, children }, depth, shared }: { entry: TreeEntry; depth: number; shared: RowContext }) {
  const { space, props, drag, nodesById, filtering, focus } = shared;
  const title = displayNavTitle(node);
  const rowRef = useRef<HTMLLIElement>(null);
  const renaming = drag.renameId === node.id;
  const finishRename = () => {
    drag.setRenameId(null);
    requestAnimationFrame(() => rowRef.current?.querySelector<HTMLAnchorElement>("a")?.focus());
  };
  const canExpand = children.length > 0;
  const folded = canExpand && !filtering && !props.expandedFolders.has(node.id);
  const active = focus.activeId === node.id;
  const childCount = folded ? `包含 ${children.length} 个子页面` : undefined;
  const favorite = readPageFavorite(node.props);
  const canDrop = drag.dragId && drag.dragId !== node.id && !getAncestorIds(nodesById, node.id).includes(drag.dragId);
  const openContext = (row: HTMLElement) => {
    const trigger = row.querySelector<HTMLButtonElement>("[data-tree-menu-trigger]");
    if (trigger?.getAttribute("aria-expanded") === "false") trigger.click();
  };
  return <>
    <li ref={rowRef} className={`${styles.navItem} ${styles.treeRow}`} style={{ "--tree-depth": depth } as CSSProperties}
      data-active={active || undefined} data-located={focus.locatedId === node.id || undefined}
      data-depth={depth} data-node-id={node.id} data-node-type={node.type ?? "doc"}
      data-parent-id={node.parentId ?? ""} data-has-children={canExpand || undefined} data-folded={folded || undefined}
      draggable={!renaming} data-dragging={drag.dragId === node.id || undefined}
      data-drop-zone={drag.dropTarget?.nodeId === node.id ? drag.dropTarget.zone : undefined}
      onDragStart={(event) => drag.startDrag(event, node.id)} onDragEnd={drag.clearDrag}
      onDragOver={(event) => { if (canDrop) drag.markDrop(event, node.id, zoneFor(event)); }}
      onDragLeave={(event) => drag.leaveDrop(event, node.id)}
      onDrop={(event) => {
        if (!canDrop) return;
        const zone = zoneFor(event);
        drag.move(event, zone === "inside" ? { spaceId: space.id, parentId: node.id } : {
          spaceId: space.id, parentId: node.parentId ?? null, ...(zone === "before" ? { beforeId: node.id } : { afterId: node.id }),
        });
      }}
      onContextMenu={(event) => {
        if (renaming) return;
        event.preventDefault();
        openContext(event.currentTarget);
      }}
      onKeyDown={(event) => {
        if (renaming || event.defaultPrevented || event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return;
        if (event.key === "F2") { event.preventDefault(); drag.setRenameId(node.id); }
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault(); openContext(event.currentTarget);
        }
      }}>
      {canExpand ? <button type="button" className={styles.chevron} aria-expanded={!folded} disabled={filtering}
        title={childCount} aria-description={childCount}
        aria-label={`${folded ? "展开" : "折叠"}「${title}」`} data-testid={`tree-toggle-${node.id}`}
        onClick={() => props.onToggleFolder(node.id)}><ChevronIcon open={!folded} /></button>
        : <span className={styles.chevronSpacer} aria-hidden />}
      {renaming ? <form className={styles.treeRename} onSubmit={(event) => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get("title") ?? "");
        finishRename();
        props.onRename(node, value);
      }}>
        <input autoFocus name="title" className={styles.treeFilterInput} defaultValue={node.title} aria-label="新标题"
          onFocus={(event) => event.currentTarget.select()} onBlur={() => drag.setRenameId(null)} onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); finishRename(); }
          }} />
      </form> : <AppLink className={styles.navRowBtn} to={pageRoute(node)} title={navNodeTooltip(node, title, nodesById)} onClick={props.onNavigate}
        draggable={false} aria-current={active ? "page" : undefined}
        onKeyDown={(event) => {
          if (!canExpand || filtering || event.nativeEvent.isComposing) return;
          if ((event.key === "ArrowRight" && folded) || (event.key === "ArrowLeft" && !folded)) {
            event.preventDefault(); props.onToggleFolder(node.id);
          }
        }}><NodeIcon node={node} /><span className={styles.navText}>{title}</span></AppLink>}
      {!renaming && <span className={styles.rowActions}>
        <DropdownMenu trigger={<MoreIcon />} triggerProps={{
          ...{ "data-tree-menu-trigger": "", "data-testid": `tree-row-more-${node.id}` },
          title: "更多操作", "aria-label": `「${title}」的更多操作`, variant: "ghost", size: "sm", className: styles.compactMenuTrigger,
        }}>
          <MenuItem icon={<PlusIcon />} disabled={props.creating} onClick={() => props.onCreateChild(node)}>新建子页面</MenuItem>
          <MenuItem icon={<EditIcon />} shortcut="F2" onClick={() => drag.setRenameId(node.id)}>重命名</MenuItem>
          <MenuItem icon={<StarIcon filled={favorite} />}
            onClick={(event) => drag.toggleFavorite(node.id, !favorite && event.detail === 0 ? rowRef.current : null)}>
            {favorite ? "取消收藏" : "收藏"}
          </MenuItem>
          <MenuItem icon={<LinkIcon />} onClick={() => props.onCopyLink(node.id)}>复制链接</MenuItem>
          <MenuItem icon={<CopyIcon />} onClick={() => props.onDuplicate(node.id)}>创建副本</MenuItem>
          <MenuItem icon={<PageLinkIcon />} onClick={() => props.onMoveModal(node)}>移动到…</MenuItem>
          <MenuSeparator />
          <MenuItem icon={<TrashIcon />} danger onClick={() => props.onDelete(node)}>移至回收站</MenuItem>
        </DropdownMenu>
      </span>}
    </li>
    {canExpand && !folded && <li className={styles.treeBranch}>
      <ul className={styles.navList} style={{ "--branch-depth": depth } as CSSProperties}>
        <TreeRows entries={children} depth={depth + 1} shared={shared} />
      </ul>
    </li>}
  </>;
}
