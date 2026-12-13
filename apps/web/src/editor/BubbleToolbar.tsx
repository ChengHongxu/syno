import { useCallback, useEffect, useRef, useState } from "react";
import { BubbleMenu } from "@tiptap/react/menus";
import type { Editor } from "@tiptap/react";
import {
  BLOCK_TRANSFORM_OPTIONS,
  getBlockTargetType,
  transformSelectionBlock,
  type BlockTransformTarget,
} from "./blocks/blockTransform.ts";
import { NOTION_BG_COLORS, NOTION_TEXT_COLORS } from "./blocks/colorPalette.ts";
import {
  AlignCenterIcon,
  AlignLeftIcon,
  AlignRightIcon,
  ColInsertAfterIcon,
  ColInsertBeforeIcon,
  HeaderColIcon,
  HeaderRowIcon,
  MergeCellsIcon,
  RowInsertAfterIcon,
  RowInsertBeforeIcon,
  SplitCellIcon,
  TrashIcon,
  applyCellAttribute,
  canDeleteSelectedColumn,
  canDeleteSelectedRow,
  getActiveCellAlign,
  getActiveCellBgColor,
  getTableHeaderState,
  isCellSelection,
  shouldShowBubbleForSelection,
} from "./blocks/tableHelpers.tsx";
import { AgentIcon, CommentIcon } from "../components/icons.tsx";
import { formatShortcut } from "../lib/shortcuts.ts";
import styles from "./BubbleToolbar.module.css";

const BUBBLE_MENU_OPTIONS = { placement: "top" as const, offset: 8 };

export interface BubbleCommentRequest {
  from: number;
  to: number;
  quote: string;
  blockId: string | null;
}

interface Props {
  editor: Editor;
  /** 兼容保留：外层若需要监听链接入口可传入；默认在工具条内联编辑链接 */
  onLinkClick?: () => void;
  /** 选中正文点击「评论」时触发行内评论创建 */
  onCommentClick?: (req: BubbleCommentRequest) => void;
  onDispatchAgent?: (instruction: string) => void;
}

type OpenPanel = "convert" | "color" | "link" | "align" | "row" | "col" | null;

/**
 * 选中文字或多单元格时浮出的统一编辑工具条（Notion 对齐升级版）：
 * - 普通文字选区：转换为 ▾ / B / I / U / S / </> / 🔗 / A ▾ / 评论
 * - 表格多格选区（CellSelection）：批量 B / I / U / S / </> / 对齐 ▾ / A ▾（文字+单元格底色）/ 行 ▾ / 列 ▾ / 合并或拆分 / 删除表格
 *   此时 TableControls 浮动条自动隐藏，保证同一时刻屏幕上最多仅有一个编辑工具条。
 */
export function BubbleToolbar({ editor, onCommentClick, onDispatchAgent }: Props) {
  const [, setTick] = useState(0);
  const [panel, setPanel] = useState<OpenPanel>(null);
  const panelRef = useRef<OpenPanel>(null);
  panelRef.current = panel;
  const [linkDraft, setLinkDraft] = useState("");
  const savedRangeRef = useRef<{ from: number; to: number } | null>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);

  // 订阅选区与内容事务变化，仅在工具条可见或从可见切回隐藏时刷新，避免正常打字时每次按键重渲染
  useEffect(() => {
    let wasVisible = false;
    const isCurrentlyVisible = () => {
      const sel = editor.state.selection;
      return !sel.empty || isCellSelection(sel) || panelRef.current !== null;
    };
    const onSelection = () => {
      const visible = isCurrentlyVisible();
      if (visible || wasVisible) {
        wasVisible = visible;
        setTick((n) => n + 1);
      }
      const sel = editor.state.selection;
      if (isCellSelection(sel)) {
        if (panelRef.current === "convert" || panelRef.current === "link") {
          setPanel(null);
        }
        return;
      }
      if (
        panelRef.current === "align" ||
        panelRef.current === "row" ||
        panelRef.current === "col" ||
        (panelRef.current === "convert" && editor.isActive("table"))
      ) {
        setPanel(null);
        return;
      }
      if (sel.empty && panelRef.current !== "link") {
        setPanel(null);
      }
    };
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean; selectionSet: boolean; storedMarksSet: boolean } }) => {
      if (!(transaction.docChanged || transaction.selectionSet || transaction.storedMarksSet)) return;
      const visible = isCurrentlyVisible();
      if (visible || wasVisible) {
        wasVisible = visible;
        setTick((n) => n + 1);
      }
    };
    editor.on("selectionUpdate", onSelection);
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("selectionUpdate", onSelection);
      editor.off("transaction", onTransaction);
    };
  }, [editor]);

  // 点击工具条外部或按 Escape 收起子面板
  useEffect(() => {
    if (!panel) return;
    const onDown = (e: PointerEvent) => {
      if (!toolbarRef.current?.contains(e.target as Node)) {
        setPanel(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPanel(null);
        if (!editor.isDestroyed) editor.commands.focus();
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [panel, editor]);

  useEffect(() => {
    if (panel === "link") {
      window.requestAnimationFrame(() => {
        linkInputRef.current?.focus();
        linkInputRef.current?.select();
      });
    }
  }, [panel]);

  const keepFocus = (fn: () => void) => (e: React.MouseEvent) => {
    e.preventDefault();
    fn();
  };

  const runAndClose = (fn: () => void) =>
    keepFocus(() => {
      setPanel(null);
      fn();
    });

  const cellSelMode = isCellSelection(editor.state.selection);
  const inTable = editor.isActive("table");

  // 当前选区所在顶层块类型
  const { $from } = editor.state.selection;
  const topNode = $from.depth >= 1 ? $from.node(1) : null;
  const activeBlockType = getBlockTargetType(topNode);
  const activeBlockLabel =
    BLOCK_TRANSFORM_OPTIONS.find((o) => o.id === activeBlockType)?.shortLabel ?? "正文";

  const activeTextColor = (editor.getAttributes("textStyle")["color"] as string | undefined) ?? null;
  const activeHighlightColor = (editor.getAttributes("highlight")["color"] as string | undefined) ?? null;
  const activeCellBgColor = cellSelMode ? getActiveCellBgColor(editor) : null;
  const activeBgColor = cellSelMode ? activeCellBgColor : activeHighlightColor;
  const activeCellAlign = cellSelMode ? getActiveCellAlign(editor) : "left";

  const { isHeaderRow, isHeaderCol } = cellSelMode
    ? getTableHeaderState(editor.state)
    : { isHeaderRow: false, isHeaderCol: false };
  const canDeleteRow = cellSelMode && canDeleteSelectedRow(editor);
  const canDeleteCol = cellSelMode && canDeleteSelectedColumn(editor);
  const canMergeCells = cellSelMode && editor.can().mergeCells();
  const canSplitCell = cellSelMode && !canMergeCells && editor.can().splitCell();
  const isLinkActive = editor.isActive("link");

  const handleTransform = (target: BlockTransformTarget) => {
    const tr = transformSelectionBlock(editor.state, target);
    if (tr) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
    setPanel(null);
  };

  const openLinkEditor = () => {
    if (panel === "link") {
      setPanel(null);
      return;
    }
    const { from, to } = editor.state.selection;
    savedRangeRef.current = { from, to };
    const existing = editor.isActive("link")
      ? ((editor.getAttributes("link")["href"] as string) ?? "")
      : "";
    setLinkDraft(existing);
    setPanel("link");
  };

  const applyLink = () => {
    const trimmed = linkDraft.trim();
    const range = savedRangeRef.current;
    const chain = editor.chain().focus();
    if (range) chain.setTextSelection(range);
    if (trimmed) {
      const href = /^(https?:\/\/|\/|mailto:|#)/i.test(trimmed) ? trimmed : `https://${trimmed}`;
      chain.setLink({ href }).run();
    } else {
      chain.unsetMark("link").run();
    }
    setPanel(null);
  };

  const removeLink = () => {
    const range = savedRangeRef.current;
    const chain = editor.chain().focus();
    if (range) chain.setTextSelection(range);
    chain.unsetMark("link").run();
    setPanel(null);
  };

  const shouldShow = useCallback(
    ({ state, from, to }: { state: Editor["state"]; from: number; to: number }) => {
      if (panelRef.current === "link") return true;
      return shouldShowBubbleForSelection(editor, state, from, to);
    },
    [editor],
  );

  return (
    <BubbleMenu
      editor={editor}
      options={BUBBLE_MENU_OPTIONS}
      shouldShow={shouldShow}
    >
      <div ref={toolbarRef} className={styles.wrap} data-testid="bubble-toolbar">
        <div
          className={styles.toolbar}
          role="toolbar"
          aria-label={cellSelMode ? "单元格批量编辑工具条" : "文本格式工具条"}
        >
          {/* 转换为 ▾（表格内隐藏，避免误替换整张表格） */}
          {!cellSelMode && !inTable && (
            <>
              <div className={styles.menuAnchor}>
                <button
                  type="button"
                  className={styles.dropdownBtn}
                  data-active={panel === "convert"}
                  onMouseDown={keepFocus(() =>
                    setPanel((cur) => (cur === "convert" ? null : "convert")),
                  )}
                  title="转换块类型"
                  aria-label="转换为"
                  aria-expanded={panel === "convert"}
                  data-testid="bubble-convert-btn"
                >
                  <span>{activeBlockLabel}</span>
                  <ChevronDownIcon />
                </button>

                {panel === "convert" && (
                  <div
                    className={`${styles.popover} ${styles.convertPopover}`}
                    role="menu"
                    aria-label="转换为块类型"
                    data-testid="bubble-convert-menu"
                  >
                    <div className={styles.sectionTitle}>转换为</div>
                    {BLOCK_TRANSFORM_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="menuitem"
                        className={styles.convertItem}
                        data-active={activeBlockType === opt.id ? "true" : undefined}
                        data-convert-target={opt.id}
                        onMouseDown={keepFocus(() => handleTransform(opt.id))}
                      >
                        <span>{opt.label}</span>
                        {activeBlockType === opt.id && <span className={styles.check}>✓</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <span className={styles.divider} aria-hidden />
            </>
          )}

          <button
            type="button"
            className={styles.btn}
            data-active={editor.isActive("bold")}
            onMouseDown={keepFocus(() => editor.chain().focus().toggleBold().run())}
            title={`加粗 ${formatShortcut("Mod+B")}`}
            aria-label="加粗"
            data-testid="bubble-bold-btn"
          >
            <strong>B</strong>
          </button>

          <button
            type="button"
            className={styles.btn}
            data-active={editor.isActive("italic")}
            onMouseDown={keepFocus(() => editor.chain().focus().toggleItalic().run())}
            title={`斜体 ${formatShortcut("Mod+I")}`}
            aria-label="斜体"
            data-testid="bubble-italic-btn"
          >
            <em>I</em>
          </button>

          <button
            type="button"
            className={styles.btn}
            data-active={editor.isActive("underline")}
            onMouseDown={keepFocus(() => editor.chain().focus().toggleUnderline().run())}
            title={`下划线 ${formatShortcut("Mod+U")}`}
            aria-label="下划线"
            data-testid="bubble-underline-btn"
          >
            <span className={styles.underlineGlyph}>U</span>
          </button>

          <button
            type="button"
            className={styles.btn}
            data-active={editor.isActive("strike")}
            onMouseDown={keepFocus(() => editor.chain().focus().toggleStrike().run())}
            title={`删除线 ${formatShortcut("Mod+Shift+S")}`}
            aria-label="删除线"
            data-testid="bubble-strike-btn"
          >
            <span className={styles.strikeGlyph}>S</span>
          </button>

          <button
            type="button"
            className={styles.btn}
            data-active={editor.isActive("code")}
            onMouseDown={keepFocus(() => editor.chain().focus().toggleCode().run())}
            title="行内代码"
            aria-label="行内代码"
            data-testid="bubble-code-btn"
          >
            <code>{"</>"}</code>
          </button>

          {!cellSelMode && (
            <button
              type="button"
              className={styles.btn}
              data-active={isLinkActive || panel === "link"}
              onMouseDown={keepFocus(openLinkEditor)}
              title={`插入链接 ${formatShortcut("Mod+K")}`}
              aria-label="插入链接"
              data-testid="bubble-link-btn"
            >
              <LinkIcon />
            </button>
          )}

          {cellSelMode && (
            <>
              <span className={styles.divider} aria-hidden />
              <div className={styles.menuAnchor}>
                <button
                  type="button"
                  className={styles.dropdownBtn}
                  data-active={panel === "align"}
                  onMouseDown={keepFocus(() =>
                    setPanel((cur) => (cur === "align" ? null : "align")),
                  )}
                  title="单元格对齐方式"
                  aria-label="单元格对齐方式"
                  aria-haspopup="menu"
                  aria-expanded={panel === "align"}
                  data-testid="bubble-align-btn"
                >
                  {activeCellAlign === "center" ? (
                    <AlignCenterIcon />
                  ) : activeCellAlign === "right" ? (
                    <AlignRightIcon />
                  ) : (
                    <AlignLeftIcon />
                  )}
                  <ChevronDownIcon />
                </button>

                {panel === "align" && (
                  <div
                    className={`${styles.popover} ${styles.alignPopover}`}
                    role="menu"
                    aria-label="选择对齐方式"
                    data-testid="bubble-align-menu"
                  >
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={activeCellAlign === "left"}
                      className={styles.menuItem}
                      data-active={activeCellAlign === "left" ? "true" : undefined}
                      onMouseDown={runAndClose(() => applyCellAttribute(editor, "align", "left"))}
                      data-testid="bubble-align-left"
                    >
                      <span className={styles.menuItemIcon}><AlignLeftIcon /></span>
                      <span className={styles.menuItemLabel}>左对齐</span>
                      {activeCellAlign === "left" && <span className={styles.check} aria-hidden>✓</span>}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={activeCellAlign === "center"}
                      className={styles.menuItem}
                      data-active={activeCellAlign === "center" ? "true" : undefined}
                      onMouseDown={runAndClose(() => applyCellAttribute(editor, "align", "center"))}
                      data-testid="bubble-align-center"
                    >
                      <span className={styles.menuItemIcon}><AlignCenterIcon /></span>
                      <span className={styles.menuItemLabel}>居中</span>
                      {activeCellAlign === "center" && <span className={styles.check} aria-hidden>✓</span>}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={activeCellAlign === "right"}
                      className={styles.menuItem}
                      data-active={activeCellAlign === "right" ? "true" : undefined}
                      onMouseDown={runAndClose(() => applyCellAttribute(editor, "align", "right"))}
                      data-testid="bubble-align-right"
                    >
                      <span className={styles.menuItemIcon}><AlignRightIcon /></span>
                      <span className={styles.menuItemLabel}>右对齐</span>
                      {activeCellAlign === "right" && <span className={styles.check} aria-hidden>✓</span>}
                    </button>
                  </div>
                )}
              </div>
            </>
          )}

          {!cellSelMode && <span className={styles.divider} aria-hidden />}

          {/* A ▾ 文字颜色与背景高亮 / 单元格背景 */}
          <div className={styles.menuAnchor}>
            <button
              type="button"
              className={styles.dropdownBtn}
              data-active={panel === "color" || Boolean(activeTextColor || activeBgColor)}
              onMouseDown={keepFocus(() =>
                setPanel((cur) => (cur === "color" ? null : "color")),
              )}
              title={cellSelMode ? "文字颜色与单元格背景" : "文字颜色与背景高亮"}
              aria-label={cellSelMode ? "文字颜色与单元格背景" : "文字与背景颜色"}
              aria-expanded={panel === "color"}
              data-testid="bubble-color-btn"
            >
              <span
                className={styles.colorGlyph}
                style={{
                  color: activeTextColor ?? undefined,
                  background: activeBgColor ?? undefined,
                }}
              >
                A
              </span>
              <ChevronDownIcon />
            </button>

            {panel === "color" && (
              <div
                className={`${styles.popover} ${styles.colorPopover}`}
                role="menu"
                aria-label={cellSelMode ? "选择文字颜色或单元格背景" : "选择文字或背景颜色"}
                data-testid="bubble-color-menu"
              >
                <div className={styles.sectionTitle}>文字颜色</div>
                <div className={styles.colorGrid}>
                  {NOTION_TEXT_COLORS.map((c) => {
                    const active = c.value === null ? !activeTextColor : activeTextColor === c.value;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        role="menuitem"
                        className={styles.swatchBtn}
                        data-active={active ? "true" : undefined}
                        data-text-color={c.id}
                        title={c.label}
                        aria-label={c.label}
                        onMouseDown={keepFocus(() => {
                          if (c.value === null) {
                            editor.chain().focus().unsetColor().run();
                          } else {
                            editor.chain().focus().setColor(c.value).run();
                          }
                          setPanel(null);
                        })}
                      >
                        <span className={styles.swatchLetter} style={{ color: c.preview }}>
                          A
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className={styles.popDivider} />

                <div className={styles.sectionTitle}>
                  {cellSelMode ? "单元格背景" : "背景高亮"}
                </div>
                <div className={styles.colorGrid}>
                  {NOTION_BG_COLORS.map((c) => {
                    const active = c.value === null ? !activeBgColor : activeBgColor === c.value;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        role="menuitem"
                        className={styles.swatchBtn}
                        data-active={active ? "true" : undefined}
                        data-bg-color={c.id}
                        title={c.label}
                        aria-label={c.label}
                        onMouseDown={keepFocus(() => {
                          if (cellSelMode) {
                            applyCellAttribute(editor, "backgroundColor", c.value);
                          } else if (c.value === null) {
                            editor.chain().focus().unsetHighlight().run();
                          } else {
                            editor.chain().focus().setHighlight({ color: c.value }).run();
                          }
                          setPanel(null);
                        })}
                      >
                        <span
                          className={styles.swatchBg}
                          style={{
                            background: c.preview === "transparent" ? "var(--paper)" : c.preview,
                          }}
                        >
                          A
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {cellSelMode && (
            <>
              <span className={styles.divider} aria-hidden />

              {/* 行 ▾ 下拉菜单 */}
              <div className={styles.menuAnchor}>
                <button
                  type="button"
                  className={styles.dropdownBtn}
                  data-active={panel === "row"}
                  onMouseDown={keepFocus(() =>
                    setPanel((cur) => (cur === "row" ? null : "row")),
                  )}
                  title="行操作"
                  aria-label="行操作"
                  aria-haspopup="menu"
                  aria-expanded={panel === "row"}
                  data-testid="bubble-row-menu-btn"
                >
                  <span>行</span>
                  <ChevronDownIcon />
                </button>

                {panel === "row" && (
                  <div
                    className={`${styles.popover} ${styles.actionPopover} ${styles.actionPopoverRight}`}
                    role="menu"
                    aria-label="行操作"
                    data-testid="bubble-row-menu"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      onMouseDown={runAndClose(() => editor.chain().focus().addRowBefore().run())}
                      data-testid="bubble-add-row-before"
                    >
                      <span className={styles.menuItemIcon}><RowInsertBeforeIcon /></span>
                      <span className={styles.menuItemLabel}>在上方插入行</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      onMouseDown={runAndClose(() => editor.chain().focus().addRowAfter().run())}
                      data-testid="bubble-add-row-after"
                    >
                      <span className={styles.menuItemIcon}><RowInsertAfterIcon /></span>
                      <span className={styles.menuItemLabel}>在下方插入行</span>
                    </button>
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={isHeaderRow}
                      className={styles.menuItem}
                      data-active={isHeaderRow ? "true" : undefined}
                      onMouseDown={runAndClose(() => editor.chain().focus().toggleHeaderRow().run())}
                      data-testid="bubble-toggle-header-row"
                    >
                      <span className={styles.menuItemIcon}><HeaderRowIcon /></span>
                      <span className={styles.menuItemLabel}>标题行</span>
                      {isHeaderRow && <span className={styles.check} aria-hidden>✓</span>}
                    </button>
                    <div className={styles.popDivider} />
                    <button
                      type="button"
                      role="menuitem"
                      className={`${styles.menuItem} ${styles.menuItemDanger}`}
                      disabled={!canDeleteRow}
                      title={canDeleteRow ? "删除选中行" : "不能删除表格的全部行"}
                      onMouseDown={runAndClose(() => {
                        if (!canDeleteRow) return;
                        editor.chain().focus().deleteRow().run();
                      })}
                      data-testid="bubble-delete-row"
                    >
                      <span className={styles.menuItemIcon}><TrashIcon /></span>
                      <span className={styles.menuItemLabel}>删除选中行</span>
                    </button>
                  </div>
                )}
              </div>

              {/* 列 ▾ 下拉菜单 */}
              <div className={styles.menuAnchor}>
                <button
                  type="button"
                  className={styles.dropdownBtn}
                  data-active={panel === "col"}
                  onMouseDown={keepFocus(() =>
                    setPanel((cur) => (cur === "col" ? null : "col")),
                  )}
                  title="列操作"
                  aria-label="列操作"
                  aria-haspopup="menu"
                  aria-expanded={panel === "col"}
                  data-testid="bubble-col-menu-btn"
                >
                  <span>列</span>
                  <ChevronDownIcon />
                </button>

                {panel === "col" && (
                  <div
                    className={`${styles.popover} ${styles.actionPopover} ${styles.actionPopoverRight}`}
                    role="menu"
                    aria-label="列操作"
                    data-testid="bubble-col-menu"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      onMouseDown={runAndClose(() => editor.chain().focus().addColumnBefore().run())}
                      data-testid="bubble-add-col-before"
                    >
                      <span className={styles.menuItemIcon}><ColInsertBeforeIcon /></span>
                      <span className={styles.menuItemLabel}>在左侧插入列</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      onMouseDown={runAndClose(() => editor.chain().focus().addColumnAfter().run())}
                      data-testid="bubble-add-col-after"
                    >
                      <span className={styles.menuItemIcon}><ColInsertAfterIcon /></span>
                      <span className={styles.menuItemLabel}>在右侧插入列</span>
                    </button>
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={isHeaderCol}
                      className={styles.menuItem}
                      data-active={isHeaderCol ? "true" : undefined}
                      onMouseDown={runAndClose(() => editor.chain().focus().toggleHeaderColumn().run())}
                      data-testid="bubble-toggle-header-col"
                    >
                      <span className={styles.menuItemIcon}><HeaderColIcon /></span>
                      <span className={styles.menuItemLabel}>标题列</span>
                      {isHeaderCol && <span className={styles.check} aria-hidden>✓</span>}
                    </button>
                    <div className={styles.popDivider} />
                    <button
                      type="button"
                      role="menuitem"
                      className={`${styles.menuItem} ${styles.menuItemDanger}`}
                      disabled={!canDeleteCol}
                      title={canDeleteCol ? "删除选中列" : "不能删除表格的全部列"}
                      onMouseDown={runAndClose(() => {
                        if (!canDeleteCol) return;
                        editor.chain().focus().deleteColumn().run();
                      })}
                      data-testid="bubble-delete-col"
                    >
                      <span className={styles.menuItemIcon}><TrashIcon /></span>
                      <span className={styles.menuItemLabel}>删除选中列</span>
                    </button>
                  </div>
                )}
              </div>

              {canMergeCells && (
                <button
                  type="button"
                  className={styles.dropdownBtn}
                  onMouseDown={runAndClose(() => editor.chain().focus().mergeCells().run())}
                  title="合并选中的单元格"
                  aria-label="合并单元格"
                  data-testid="bubble-merge-cells"
                >
                  <MergeCellsIcon />
                  <span>合并</span>
                </button>
              )}

              {canSplitCell && (
                <button
                  type="button"
                  className={styles.dropdownBtn}
                  onMouseDown={runAndClose(() => editor.chain().focus().splitCell().run())}
                  title="拆分合并的单元格"
                  aria-label="拆分单元格"
                  data-testid="bubble-split-cell"
                >
                  <SplitCellIcon />
                  <span>拆分</span>
                </button>
              )}

              <span className={styles.divider} aria-hidden />

              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                onMouseDown={runAndClose(() => editor.chain().focus().deleteTable().run())}
                title="删除整个表格"
                aria-label="删除整个表格"
                data-testid="bubble-delete-table"
              >
                <TrashIcon />
              </button>
            </>
          )}

          {!cellSelMode && (onCommentClick || onDispatchAgent) && (
            <span className={styles.divider} aria-hidden />
          )}

          {!cellSelMode && onCommentClick && (
            <button
              type="button"
              className={styles.dropdownBtn}
              onMouseDown={keepFocus(() => {
                const sel = editor.state.selection;
                if (sel.empty) return;
                const quote = editor.state.doc.textBetween(sel.from, sel.to, " ").trim().slice(0, 300);
                let blockId: string | null = null;
                for (let d = sel.$from.depth; d >= 1; d--) {
                  const bid = sel.$from.node(d).attrs["blockId"];
                  if (typeof bid === "string" && bid) {
                    blockId = bid;
                    break;
                  }
                }
                setPanel(null);
                onCommentClick({ from: sel.from, to: sel.to, quote, blockId });
              })}
              title="对选中文字添加行内评论"
              aria-label="评论"
              data-testid="bubble-comment-btn"
            >
              <CommentIcon size={16} />
              <span>评论</span>
            </button>
          )}

          {!cellSelMode && onDispatchAgent && (
            <button
              type="button"
              className={styles.dropdownBtn}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const { from, to } = editor.state.selection;
                const quote = editor.state.doc.textBetween(from, to, " ").trim().slice(0, 500);
                if (!quote) return;
                setPanel(null);
                onDispatchAgent(`请结合以下选中内容协助处理：\n> ${quote}\n\n`);
              }}
              title="委派 Agent"
              aria-label="委派 Agent"
              data-testid="bubble-dispatch-agent"
            >
              <AgentIcon size={16} />
              <span className={styles.dispatchLabel}>委派 Agent</span>
            </button>
          )}
        </div>

        {/* 内联链接输入框 */}
        {!cellSelMode && panel === "link" && (
          <form
            className={styles.linkBar}
            onSubmit={(e) => {
              e.preventDefault();
              applyLink();
            }}
            data-testid="bubble-link-bar"
          >
            <input
              ref={linkInputRef}
              type="text"
              className={styles.linkInput}
              value={linkDraft}
              onChange={(e) => setLinkDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setPanel(null);
                  editor.commands.focus();
                }
              }}
              placeholder="粘贴或输入链接（https://…）"
              aria-label="链接地址"
            />
            <button type="submit" className={styles.linkConfirm}>
              确认
            </button>
            {isLinkActive && (
              <button
                type="button"
                className={styles.linkRemove}
                onClick={removeLink}
              >
                移除
              </button>
            )}
          </form>
        )}
      </div>
    </BubbleMenu>
  );
}

function LinkIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}

function ChevronDownIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}
