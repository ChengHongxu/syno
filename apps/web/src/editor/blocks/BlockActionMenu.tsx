/**
 * 块操作菜单（H-07 / N2-B）：点击 ⋮⋮ 把手弹出。
 *
 * 能力：
 * - 转换为 ▸（11 种顶级块安全互转，0 RangeError）
 * - 文字与背景颜色 ▸（与 BubbleToolbar 共用 Notion 10 色板）
 * - 复制块链接（/?n=<nodeId>#block-<blockId>）
 * - 移动到… ▸（上移 / 下移 / 移至顶部 / 移至底部）
 * - 创建副本（自动补发新 blockId）
 * - 删除
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  BLOCK_ID,
  findBlockById,
  moveBlock,
  rootBlockIds,
} from "@syno/editor";
import {
  deleteBlockAnyDepth,
  getBlockSiblingMoveCaps,
  moveBlockInParentBy,
} from "./blockLayoutOps.ts";
import {
  BLOCK_TRANSFORM_OPTIONS,
  applyBlockColor,
  getBlockTargetType,
  transformBlockById,
  type BlockTransformTarget,
} from "./blockTransform.ts";
import { NOTION_BG_COLORS, NOTION_TEXT_COLORS } from "./colorPalette.ts";
import styles from "./BlockActionMenu.module.css";

interface Props {
  editor: Editor;
  blockId: string;
  nodeId?: string;
  /** 锚点：把手按钮的 getBoundingClientRect */
  anchor: DOMRect;
  onClose: () => void;
  onFeedback?: (message: string) => void;
}

type SubmenuId = "convert" | "color" | "move";

interface SearchableAction {
  id: string;
  group: string;
  label: string;
  keywords: string;
  danger?: boolean;
  icon: React.ReactNode;
  action: () => void;
}

/** 克隆节点并递归清空所有 blockId，交由 BlockIdAssigner 统一补发新 ULID */
function cloneWithoutBlockIds(node: PMNode): PMNode {
  const nextAttrs =
    BLOCK_ID in node.attrs ? { ...node.attrs, [BLOCK_ID]: null } : node.attrs;
  if (node.isLeaf || node.isText) {
    return node.isText ? node : node.type.create(nextAttrs, null, node.marks);
  }
  const children: PMNode[] = [];
  node.forEach((child) => {
    children.push(cloneWithoutBlockIds(child));
  });
  return node.type.create(nextAttrs, children, node.marks);
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }
}

export default function BlockActionMenu({
  editor,
  blockId,
  nodeId,
  anchor,
  onClose,
  onFeedback,
}: Props) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [openSub, setOpenSub] = useState<SubmenuId | null>(null);
  const [subTop, setSubTop] = useState<number>(anchor.top);

  const menuRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const posStyle = useMemo(() => positionMenu(anchor), [anchor]);

  const found = findBlockById(editor.state.doc, blockId);
  const currentType = getBlockTargetType(found?.node);
  const moveCaps = getBlockSiblingMoveCaps(editor.state.doc, blockId);
  const canMoveUp = moveCaps.canMoveUp;
  const canMoveDown = moveCaps.canMoveDown;

  const runConvert = useCallback(
    (target: BlockTransformTarget) => {
      onClose();
      if (editor.isDestroyed) return;
      const tr = transformBlockById(editor.state, blockId, target);
      if (tr) {
        editor.view.dispatch(tr);
        editor.view.focus();
      }
    },
    [editor, blockId, onClose],
  );

  const runColor = useCallback(
    (kind: "text" | "background", value: string | null) => {
      onClose();
      if (editor.isDestroyed) return;
      const tr = applyBlockColor(editor.state, blockId, kind, value);
      if (tr) {
        editor.view.dispatch(tr);
        editor.view.focus();
      }
    },
    [editor, blockId, onClose],
  );

  const runCopyLink = useCallback(() => {
    const resolvedNodeId =
      nodeId || new URLSearchParams(window.location.search).get("n")?.trim() || "";
    const url = resolvedNodeId
      ? `${window.location.origin}/?n=${encodeURIComponent(resolvedNodeId)}#block-${encodeURIComponent(blockId)}`
      : `${window.location.origin}${window.location.pathname}${window.location.search}#block-${encodeURIComponent(blockId)}`;
    void copyText(url).then(() => {
      onFeedback?.("已复制块链接");
    });
    onClose();
  }, [blockId, nodeId, onClose, onFeedback]);

  const runMove = useCallback(
    (dir: "up" | "down" | "top" | "bottom") => {
      onClose();
      if (editor.isDestroyed) return;
      const ids = rootBlockIds(editor.state.doc);
      let tr = null;
      if (dir === "up") {
        tr = moveBlockInParentBy(editor.state, blockId, -1);
      } else if (dir === "down") {
        tr = moveBlockInParentBy(editor.state, blockId, 1);
      } else if (dir === "top") {
        tr = moveBlock(editor.state, blockId, { afterId: null })?.tr ?? null;
      } else if (dir === "bottom" && ids.length > 0) {
        const lastId = ids[ids.length - 1]!;
        if (lastId !== blockId) {
          tr = moveBlock(editor.state, blockId, { afterId: lastId })?.tr ?? null;
        }
      }
      if (tr) {
        editor.view.dispatch(tr);
        editor.view.focus();
      }
    },
    [editor, blockId, onClose],
  );

  const runDuplicate = useCallback(() => {
    onClose();
    if (editor.isDestroyed) return;
    const hit = findBlockById(editor.state.doc, blockId);
    if (!hit) return;
    const copy = cloneWithoutBlockIds(hit.node);
    const tr = editor.state.tr.insert(hit.pos + hit.node.nodeSize, copy);
    editor.view.dispatch(tr);
    editor.view.focus();
  }, [editor, blockId, onClose]);

  const runDelete = useCallback(() => {
    onClose();
    if (editor.isDestroyed) return;
    const tr = deleteBlockAnyDepth(editor.state, blockId);
    if (tr) editor.view.dispatch(tr);
    editor.view.focus();
  }, [editor, blockId, onClose]);

  // 搜索态扁平项列表（包含全部子菜单项）
  const flatActions = useMemo<SearchableAction[]>(() => {
    const list: SearchableAction[] = [
      ...BLOCK_TRANSFORM_OPTIONS.map((opt) => ({
        id: `to-${opt.id}`,
        group: "转换为",
        label: opt.label,
        keywords: `convert turn into 转换 ${opt.keywords}`,
        icon: <TransformIcon target={opt.id} />,
        action: () => runConvert(opt.id),
      })),
      ...NOTION_TEXT_COLORS.map((c) => ({
        id: `text-${c.id}`,
        group: "文字颜色",
        label: c.label,
        keywords: `color text 颜色 文字 ${c.id} ${c.label}`,
        icon: (
          <span className={styles.swatchLetter} style={{ color: c.preview }}>
            A
          </span>
        ),
        action: () => runColor("text", c.value),
      })),
      ...NOTION_BG_COLORS.map((c) => ({
        id: `bg-${c.id}`,
        group: "背景颜色",
        label: c.label,
        keywords: `bg background highlight 高亮 背景 ${c.id} ${c.label}`,
        icon: (
          <span
            className={styles.swatchBox}
            style={{ background: c.preview === "transparent" ? "var(--paper)" : c.preview }}
          >
            A
          </span>
        ),
        action: () => runColor("background", c.value),
      })),
      {
        id: "copy-link",
        group: "操作",
        label: "复制块链接",
        keywords: "copy link anchor block 复制 链接 锚点",
        icon: <LinkIcon />,
        action: runCopyLink,
      },
      {
        id: "edit-provenance",
        group: "操作",
        label: "来源与依据",
        keywords: "provenance source citation evidence 来源 依据 引用 溯源",
        icon: <ProvenanceIcon />,
        action: () => {
          onClose();
          if (editor.isDestroyed) return;
          editor.view.dom.dispatchEvent(
            new CustomEvent("syno:edit-block-provenance", { detail: { blockId }, bubbles: true }),
          );
        },
      },
      {
        id: "move-up",
        group: "移动到",
        label: "上移一层",
        keywords: "move up 上移",
        icon: <ArrowUpIcon />,
        action: () => runMove("up"),
      },
      {
        id: "move-down",
        group: "移动到",
        label: "下移一层",
        keywords: "move down 下移",
        icon: <ArrowDownIcon />,
        action: () => runMove("down"),
      },
      {
        id: "move-top",
        group: "移动到",
        label: "移至页面顶部",
        keywords: "move top first 顶部 最前",
        icon: <ArrowUpIcon />,
        action: () => runMove("top"),
      },
      {
        id: "move-bottom",
        group: "移动到",
        label: "移至页面底部",
        keywords: "move bottom last 底部 最后",
        icon: <ArrowDownIcon />,
        action: () => runMove("bottom"),
      },
      {
        id: "duplicate",
        group: "操作",
        label: "创建副本",
        keywords: "duplicate copy clone 复制 副本",
        icon: <CopyIcon />,
        action: runDuplicate,
      },
      {
        id: "delete",
        group: "操作",
        label: "删除",
        keywords: "delete remove trash 删除",
        danger: true,
        icon: <TrashIcon />,
        action: runDelete,
      },
    ];
    return list;
  }, [runColor, runConvert, runCopyLink, runDelete, runDuplicate, runMove]);

  const searching = query.trim().length > 0;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return flatActions.filter(
      (it) =>
        it.label.toLowerCase().includes(q) ||
        it.keywords.toLowerCase().includes(q),
    );
  }, [flatActions, query]);

  useEffect(() => {
    setActiveIdx(0);
    if (query.trim()) setOpenSub(null);
  }, [query]);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || subRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [onClose]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (openSub) {
          setOpenSub(null);
        } else {
          onClose();
        }
        return;
      }
      if (!searching) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => (i + 1) % Math.max(filtered.length, 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => (i - 1 + Math.max(filtered.length, 1)) % Math.max(filtered.length, 1));
      } else if (e.key === "Enter") {
        e.preventDefault();
        filtered[activeIdx]?.action();
      }
    },
    [searching, filtered, activeIdx, openSub, onClose],
  );

  const openSubmenu = (id: SubmenuId, el: HTMLElement) => {
    setOpenSub(id);
    setSubTop(el.getBoundingClientRect().top);
  };

  const subPos = useMemo(() => {
    if (!openSub) return null;
    const menuRect = menuRef.current?.getBoundingClientRect();
    const baseLeft = menuRect ? menuRect.left : Number(posStyle.left ?? 8);
    const baseRight = menuRect ? menuRect.right : baseLeft + 265;
    const subW = openSub === "color" ? 236 : 210;
    const subH = openSub === "color" ? 360 : openSub === "convert" ? 340 : 140;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = baseRight + 6;
    if (left + subW > vw - 8) {
      left = Math.max(8, baseLeft - subW - 6);
    }
    const top = Math.max(8, Math.min(subTop, vh - subH - 8));
    return { left, top, width: subW };
  }, [openSub, posStyle.left, subTop]);

  const groupedSearch = useMemo(() => groupItems(filtered), [filtered]);

  return createPortal(
    <>
      <div
        ref={menuRef}
        className={styles.menu}
        style={posStyle}
        role="menu"
        aria-label="块操作"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-testid="block-action-menu"
      >
        <div className={styles.searchWrap}>
          <input
            ref={inputRef}
            className={styles.search}
            type="text"
            placeholder="搜索操作…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索操作"
          />
        </div>

        <div className={styles.list} role="group">
          {searching ? (
            filtered.length === 0 ? (
              <div className={styles.empty}>无匹配操作</div>
            ) : (
              groupedSearch.map(([group, groupList], gi) => (
                <div key={group}>
                  {gi > 0 && <div className={styles.separator} />}
                  <div className={styles.group}>{group}</div>
                  {groupList.map((item) => {
                    const idx = filtered.indexOf(item);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={[styles.item, item.danger ? styles.danger : ""].join(" ").trim()}
                        role="menuitem"
                        data-active={String(idx === activeIdx)}
                        onPointerEnter={() => setActiveIdx(idx)}
                        onClick={item.action}
                      >
                        <span className={styles.iconSlot}>{item.icon}</span>
                        <span className={styles.itemLabel}>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ))
            )
          ) : (
            <>
              <button
                type="button"
                className={styles.item}
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={openSub === "convert"}
                data-active={String(openSub === "convert")}
                onPointerEnter={(e) => openSubmenu("convert", e.currentTarget)}
                onClick={(e) => openSubmenu("convert", e.currentTarget)}
                data-testid="block-menu-convert"
              >
                <span className={styles.iconSlot}><ConvertIcon /></span>
                <span className={styles.itemLabel}>转换为</span>
                <span className={styles.chevron} aria-hidden>▸</span>
              </button>

              <button
                type="button"
                className={styles.item}
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={openSub === "color"}
                data-active={String(openSub === "color")}
                onPointerEnter={(e) => openSubmenu("color", e.currentTarget)}
                onClick={(e) => openSubmenu("color", e.currentTarget)}
                data-testid="block-menu-color"
              >
                <span className={styles.iconSlot}><PaletteIcon /></span>
                <span className={styles.itemLabel}>文字与背景颜色</span>
                <span className={styles.chevron} aria-hidden>▸</span>
              </button>

              <div className={styles.separator} />

              <button
                type="button"
                className={styles.item}
                role="menuitem"
                onPointerEnter={() => setOpenSub(null)}
                onClick={runCopyLink}
                data-testid="block-menu-copy-link"
              >
                <span className={styles.iconSlot}><LinkIcon /></span>
                <span className={styles.itemLabel}>复制块链接</span>
              </button>

              <button
                type="button"
                className={styles.item}
                role="menuitem"
                onPointerEnter={() => setOpenSub(null)}
                onClick={() => {
                  onClose();
                  if (editor.isDestroyed) return;
                  editor.view.dom.dispatchEvent(
                    new CustomEvent("syno:edit-block-provenance", { detail: { blockId }, bubbles: true }),
                  );
                }}
                data-testid="block-menu-provenance"
              >
                <span className={styles.iconSlot}><ProvenanceIcon /></span>
                <span className={styles.itemLabel}>来源与依据</span>
              </button>

              <button
                type="button"
                className={styles.item}
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={openSub === "move"}
                data-active={String(openSub === "move")}
                onPointerEnter={(e) => openSubmenu("move", e.currentTarget)}
                onClick={(e) => openSubmenu("move", e.currentTarget)}
                data-testid="block-menu-move"
              >
                <span className={styles.iconSlot}><MoveIcon /></span>
                <span className={styles.itemLabel}>移动到…</span>
                <span className={styles.chevron} aria-hidden>▸</span>
              </button>

              <button
                type="button"
                className={styles.item}
                role="menuitem"
                onPointerEnter={() => setOpenSub(null)}
                onClick={runDuplicate}
                data-testid="block-menu-duplicate"
              >
                <span className={styles.iconSlot}><CopyIcon /></span>
                <span className={styles.itemLabel}>创建副本</span>
              </button>

              <div className={styles.separator} />

              <button
                type="button"
                className={`${styles.item} ${styles.danger}`}
                role="menuitem"
                onPointerEnter={() => setOpenSub(null)}
                onClick={runDelete}
                data-testid="block-menu-delete"
              >
                <span className={styles.iconSlot}><TrashIcon /></span>
                <span className={styles.itemLabel}>删除</span>
              </button>
            </>
          )}
        </div>
      </div>

      {!searching && openSub && subPos && (
        <div
          ref={subRef}
          className={styles.submenu}
          style={{ left: subPos.left, top: subPos.top, width: subPos.width }}
          role="menu"
          aria-label={
            openSub === "convert"
              ? "转换为"
              : openSub === "color"
                ? "文字与背景颜色"
                : "移动到"
          }
          data-testid={`block-submenu-${openSub}`}
        >
          {openSub === "convert" && (
            <div className={styles.subList}>
              <div className={styles.group}>转换为</div>
              {BLOCK_TRANSFORM_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitem"
                  className={styles.item}
                  data-active={String(currentType === opt.id)}
                  data-convert-target={opt.id}
                  onClick={() => runConvert(opt.id)}
                >
                  <span className={styles.iconSlot}><TransformIcon target={opt.id} /></span>
                  <span className={styles.itemLabel}>{opt.label}</span>
                  {currentType === opt.id && <span className={styles.check}>✓</span>}
                </button>
              ))}
            </div>
          )}

          {openSub === "color" && (
            <div className={styles.subList}>
              <div className={styles.group}>文字颜色</div>
              <div className={styles.colorGrid}>
                {NOTION_TEXT_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="menuitem"
                    className={styles.colorCell}
                    title={c.label}
                    aria-label={c.label}
                    onClick={() => runColor("text", c.value)}
                  >
                    <span className={styles.swatchLetter} style={{ color: c.preview }}>
                      A
                    </span>
                  </button>
                ))}
              </div>
              <div className={styles.separator} />
              <div className={styles.group}>背景颜色</div>
              <div className={styles.colorGrid}>
                {NOTION_BG_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="menuitem"
                    className={styles.colorCell}
                    title={c.label}
                    aria-label={c.label}
                    onClick={() => runColor("background", c.value)}
                  >
                    <span
                      className={styles.swatchBox}
                      style={{
                        background: c.preview === "transparent" ? "var(--paper)" : c.preview,
                      }}
                    >
                      A
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {openSub === "move" && (
            <div className={styles.subList}>
              <div className={styles.group}>移动到</div>
              <button
                type="button"
                role="menuitem"
                className={styles.item}
                disabled={!canMoveUp}
                onClick={() => runMove("up")}
              >
                <span className={styles.iconSlot}><ArrowUpIcon /></span>
                <span className={styles.itemLabel}>上移一层</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.item}
                disabled={!canMoveDown}
                onClick={() => runMove("down")}
              >
                <span className={styles.iconSlot}><ArrowDownIcon /></span>
                <span className={styles.itemLabel}>下移一层</span>
              </button>
              <div className={styles.separator} />
              <button
                type="button"
                role="menuitem"
                className={styles.item}
                disabled={!canMoveUp}
                onClick={() => runMove("top")}
              >
                <span className={styles.iconSlot}><ArrowUpIcon /></span>
                <span className={styles.itemLabel}>移至页面顶部</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.item}
                disabled={!canMoveDown}
                onClick={() => runMove("bottom")}
              >
                <span className={styles.iconSlot}><ArrowDownIcon /></span>
                <span className={styles.itemLabel}>移至页面底部</span>
              </button>
            </div>
          )}
        </div>
      )}
    </>,
    document.body,
  );
}

function groupItems(items: SearchableAction[]): [string, SearchableAction[]][] {
  const map = new Map<string, SearchableAction[]>();
  for (const item of items) {
    if (!map.has(item.group)) map.set(item.group, []);
    map.get(item.group)!.push(item);
  }
  return Array.from(map.entries());
}

/* ── 定位：手柄左侧 8px 间距，不超出视口 ── */
function positionMenu(anchor: DOMRect): React.CSSProperties {
  const menuW = 265;
  const menuH = 260;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = anchor.left - menuW - 8;
  if (left < 8) left = anchor.right + 8;
  if (left + menuW > vw - 8) left = vw - menuW - 8;

  let top = anchor.top;
  if (top + menuH > vh - 8) top = Math.max(8, vh - menuH - 8);

  return { left, top };
}

/* ── 轻量单色图标 ── */
function TransformIcon({ target }: { target: BlockTransformTarget }) {
  switch (target) {
    case "paragraph":
      return <span className={styles.textBadge}>T</span>;
    case "heading1":
      return <span className={styles.textBadge}>H1</span>;
    case "heading2":
      return <span className={styles.textBadge}>H2</span>;
    case "heading3":
      return <span className={styles.textBadge}>H3</span>;
    case "bulletList":
      return <ListIcon />;
    case "orderedList":
      return <span className={styles.textBadge}>1.</span>;
    case "taskList":
      return <CheckIcon />;
    case "toggle":
      return <ToggleIcon />;
    case "blockquote":
      return <QuoteIcon />;
    case "callout":
      return <CalloutIcon />;
    case "codeBlock":
      return <CodeIcon />;
  }
}

function ConvertIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="17 1 21 5 17 9" />
      <path d="M3 11V9a4 4 0 0 1 4-4h14" />
      <polyline points="7 23 3 19 7 15" />
      <path d="M21 13v2a4 4 0 0 1-4 4H3" />
    </svg>
  );
}
function PaletteIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 2a10 10 0 1 0 0 20 2.5 2.5 0 0 0 2.5-2.5c0-.6-.2-1.2-.6-1.6-.4-.4-.6-1-.6-1.6A2.3 2.3 0 0 1 15.6 14H18a4 4 0 0 0 4-4c0-4.4-4.5-8-10-8z" />
      <circle cx="8" cy="10" r="1" fill="currentColor" />
      <circle cx="12" cy="7" r="1" fill="currentColor" />
      <circle cx="16" cy="10" r="1" fill="currentColor" />
    </svg>
  );
}
function LinkIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}
function ProvenanceIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="11" x2="12" y2="16" />
      <circle cx="12" cy="8" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}
function MoveIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="5 9 2 12 5 15" /><polyline points="9 5 12 2 15 5" />
      <polyline points="15 19 12 22 9 19" /><polyline points="19 9 22 12 19 15" />
      <line x1="2" y1="12" x2="22" y2="12" /><line x1="12" y1="2" x2="12" y2="22" />
    </svg>
  );
}
function ArrowUpIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="19" x2="12" y2="5" /><polyline points="5 12 12 5 19 12" />
    </svg>
  );
}
function ArrowDownIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" /><polyline points="19 12 12 19 5 12" />
    </svg>
  );
}
function TrashIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" />
    </svg>
  );
}
function CopyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}
function ListIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <line x1="9" y1="6" x2="20" y2="6" /><line x1="9" y1="12" x2="20" y2="12" /><line x1="9" y1="18" x2="20" y2="18" />
      <circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="4" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="4" cy="18" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}
function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="5" width="14" height="14" rx="2" /><path d="M7 12l3 3 7-7" />
    </svg>
  );
}
function QuoteIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <path d="M3 21c3 0 7-1 7-8V5H4v8c0 7 4 8 7 8" /><path d="M13 21c3 0 7-1 7-8V5h-6v8c0 7 4 8 7 8" />
    </svg>
  );
}
function CodeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" />
    </svg>
  );
}
function CalloutIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}
function ToggleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}
