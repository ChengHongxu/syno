/**
 * 块操作菜单（H-07）：点击 ⋮⋮ 把手弹出，提供删除、复制副本、转换为等操作。
 * 265px 宽浮层，顶部搜索框，28px 条目，20px 图标（实测 06-block-interaction.md）。
 */
import { useEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import { deleteBlocks } from "@syno/editor";
import { findBlockById } from "@syno/editor";
import styles from "./BlockActionMenu.module.css";

interface Props {
  editor: Editor;
  blockId: string;
  /** 锚点：把手按钮的 getBoundingClientRect */
  anchor: DOMRect;
  onClose: () => void;
}

type ConvertTarget =
  | "paragraph"
  | "heading"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "blockquote"
  | "codeBlock"
  | "callout"
  | "toggle";

interface MenuItem {
  id: string;
  label: string;
  keywords: string;
  group: string;
  icon: React.ReactNode;
  danger?: boolean;
  action: () => void;
}

export default function BlockActionMenu({ editor, blockId, anchor, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  /* ── 位置：手柄左侧，对齐手柄顶部 ── */
  const style = positionMenu(anchor);

  /* ── 菜单项定义 ── */
  const items = useMenuItems(editor, blockId, onClose);

  const filtered = query.trim()
    ? items.filter(
        (it) =>
          it.label.includes(query) ||
          it.keywords.includes(query.toLowerCase()),
      )
    : items;

  /* 重置高亮 */
  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  /* 聚焦搜索框 */
  useEffect(() => {
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  /* 外点关闭 */
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [onClose]);

  /* 键盘 */
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => (i + 1) % Math.max(filtered.length, 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => (i - 1 + Math.max(filtered.length, 1)) % Math.max(filtered.length, 1));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        filtered[activeIdx]?.action();
        return;
      }
    },
    [filtered, activeIdx, onClose],
  );

  /* 分组渲染 */
  const groups = groupItems(filtered);

  return createPortal(
    <div
      ref={menuRef}
      className={styles.menu}
      style={style}
      role="menu"
      aria-label="块操作"
      tabIndex={-1}
      onKeyDown={onKeyDown}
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
        {filtered.length === 0 && (
          <div className={styles.empty}>无匹配操作</div>
        )}
        {groups.map(([group, groupItems], gi) => (
          <div key={group}>
            {gi > 0 && <div className={styles.separator} />}
            <div className={styles.group}>{group}</div>
            {groupItems.map((item) => {
              const globalIdx = filtered.indexOf(item);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={[styles.item, item.danger ? styles.danger : ""].join(" ").trim()}
                  role="menuitem"
                  data-active={String(globalIdx === activeIdx)}
                  onPointerEnter={() => setActiveIdx(globalIdx)}
                  onClick={item.action}
                >
                  {item.icon}
                  {item.label}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

/* ── 菜单项构造 ── */
function useMenuItems(editor: Editor, blockId: string, onClose: () => void): MenuItem[] {
  const convert = (type: ConvertTarget) => () => {
    onClose();
    const found = findBlockById(editor.state.doc, blockId);
    if (!found) return;
    const { pos, node } = found;
    const schema = editor.state.schema;
    const nodeType = schema.nodes[type];
    if (!nodeType) return;

    // 列表类节点的 content 是 listItem+/taskItem+，段落内容不能直接塞进去：
    // setNodeMarkup 会抛 RangeError。包一层列表项，用 replaceWith 整块替换。
    const listKind =
      type === "bulletList" || type === "orderedList"
        ? "listItem"
        : type === "taskList"
          ? "taskItem"
          : null;

    if (listKind) {
      const itemType = schema.nodes[listKind];
      const paragraphType = schema.nodes["paragraph"];
      if (!itemType || !paragraphType) return;
      // 无论源块是段落、列表还是折叠块，取纯文本重建段落最稳：
      // 直接搬 firstChild 时它可能是 listItem/toggle 等容器，段落装不下会抛
      // RangeError: Invalid content for node type paragraph
      const text = node.textContent;
      const paragraph = text
        ? paragraphType.create(null, schema.text(text))
        : paragraphType.create();
      const itemAttrs = listKind === "taskItem" ? { checked: false } : {};
      const item = itemType.create(itemAttrs, paragraph);
      const listNode = nodeType.create(null, item);
      const tr = editor.state.tr.replaceWith(pos, pos + node.nodeSize, listNode);
      editor.view.dispatch(tr);
      editor.view.focus();
      return;
    }

    const tr = editor.state.tr.setNodeMarkup(pos, nodeType, {
      ...node.attrs,
      // heading 默认 level 1
      ...(type === "heading" ? { level: 1 } : {}),
    });
    editor.view.dispatch(tr);
    editor.view.focus();
  };

  const duplicate = () => {
    onClose();
    const found = findBlockById(editor.state.doc, blockId);
    if (!found) return;
    const { pos, node } = found;
    // 在节点结束位置插入克隆（blockId 会由 BlockIdAssigner 插件自动补发新 ID）
    const copy = node.type.create(
      { ...node.attrs, blockId: null },
      node.content,
      node.marks,
    );
    const tr = editor.state.tr.insert(pos + node.nodeSize, copy);
    editor.view.dispatch(tr);
    editor.view.focus();
  };

  const remove = () => {
    onClose();
    const tr = deleteBlocks(editor.state, [blockId]);
    if (tr) editor.view.dispatch(tr);
    editor.view.focus();
  };

  return [
    {
      id: "delete",
      group: "操作",
      label: "删除",
      keywords: "delete remove 删除",
      icon: <TrashIcon />,
      danger: true,
      action: remove,
    },
    {
      id: "duplicate",
      group: "操作",
      label: "复制副本",
      keywords: "duplicate copy 复制 副本",
      icon: <CopyIcon />,
      action: duplicate,
    },
    {
      id: "to-text",
      group: "转换为",
      label: "文本",
      keywords: "text paragraph 文本 段落",
      icon: <TextIcon />,
      action: convert("paragraph"),
    },
    {
      id: "to-h1",
      group: "转换为",
      label: "标题",
      keywords: "heading h1 标题",
      icon: <HeadingIcon />,
      action: convert("heading"),
    },
    {
      id: "to-bullet",
      group: "转换为",
      label: "无序列表",
      keywords: "bullet list 列表 无序",
      icon: <ListIcon />,
      action: convert("bulletList"),
    },
    {
      id: "to-todo",
      group: "转换为",
      label: "待办",
      keywords: "todo task checkbox 待办 勾选",
      icon: <CheckIcon />,
      action: convert("taskList"),
    },
    {
      id: "to-quote",
      group: "转换为",
      label: "引用",
      keywords: "quote blockquote 引用",
      icon: <QuoteIcon />,
      action: convert("blockquote"),
    },
    {
      id: "to-code",
      group: "转换为",
      label: "代码块",
      keywords: "code codeblock 代码",
      icon: <CodeIcon />,
      action: convert("codeBlock"),
    },
    {
      id: "to-callout",
      group: "转换为",
      label: "强调块",
      keywords: "callout note 强调 提示",
      icon: <CalloutIcon />,
      action: convert("callout"),
    },
    {
      id: "to-toggle",
      group: "转换为",
      label: "折叠块",
      keywords: "toggle collapse 折叠",
      icon: <ToggleIcon />,
      action: convert("toggle"),
    },
  ];
}

function groupItems(items: MenuItem[]): [string, MenuItem[]][] {
  const map = new Map<string, MenuItem[]>();
  for (const item of items) {
    if (!map.has(item.group)) map.set(item.group, []);
    map.get(item.group)!.push(item);
  }
  return Array.from(map.entries());
}

/* ── 定位：左侧 8px 间距，不超出视口 ── */
function positionMenu(anchor: DOMRect): React.CSSProperties {
  const menuW = 265;
  const menuH = 400; // 估算，不超出时不影响
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = anchor.left - menuW - 8;
  if (left < 8) left = anchor.right + 8;
  if (left + menuW > vw - 8) left = vw - menuW - 8;

  let top = anchor.top;
  if (top + menuH > vh - 8) top = Math.max(8, vh - menuH - 8);

  return { left, top };
}

/* ── 轻量 SVG 图标（20px，单色） ── */
function TrashIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>
    </svg>
  );
}
function CopyIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
    </svg>
  );
}
function TextIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <path d="M4 7V5h16v2"/><path d="M9 20h6"/><path d="M12 5v15"/>
    </svg>
  );
}
function HeadingIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <path d="M4 12h16"/><path d="M4 5v14"/><path d="M20 5v14"/>
    </svg>
  );
}
function ListIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/>
      <circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none"/>
      <circle cx="4" cy="12" r="1.5" fill="currentColor" stroke="none"/>
      <circle cx="4" cy="18" r="1.5" fill="currentColor" stroke="none"/>
    </svg>
  );
}
function CheckIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="5" width="14" height="14" rx="2"/><path d="M7 12l3 3 7-7"/>
    </svg>
  );
}
function QuoteIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <path d="M3 21c3 0 7-1 7-8V5H4v8c0 7 4 8 7 8"/><path d="M13 21c3 0 7-1 7-8V5h-6v8c0 7 4 8 7 8"/>
    </svg>
  );
}
function CodeIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>
    </svg>
  );
}
function CalloutIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
    </svg>
  );
}
function ToggleIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="9 18 15 12 9 6"/>
    </svg>
  );
}
