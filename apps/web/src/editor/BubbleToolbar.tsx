import { useCallback, useEffect, useRef, useState } from "react";
import { isTextSelection } from "@tiptap/core";
import { BubbleMenu } from "@tiptap/react/menus";
import type { Editor } from "@tiptap/react";
import {
  BLOCK_TRANSFORM_OPTIONS,
  getBlockTargetType,
  transformSelectionBlock,
  type BlockTransformTarget,
} from "./blocks/blockTransform.ts";
import { NOTION_BG_COLORS, NOTION_TEXT_COLORS } from "./blocks/colorPalette.ts";
import { CommentIcon } from "../components/icons.tsx";
import { formatShortcut } from "../lib/shortcuts.ts";
import styles from "./BubbleToolbar.module.css";

const BUBBLE_MENU_OPTIONS = { placement: "top" as const, offset: 8 };

type CellAlign = "left" | "center" | "right";

interface CellSelectionLike {
  $anchorCell: { pos: number };
  $headCell: { pos: number };
  forEachCell?: (f: (node: { attrs: Record<string, unknown> }, pos: number) => void) => void;
}

function isCellSelection(sel: unknown): sel is CellSelectionLike {
  return Boolean(sel && typeof sel === "object" && "$anchorCell" in sel && "$headCell" in sel);
}

function applyCellAttribute(editor: Editor, name: string, value: string | null): void {
  if (editor.chain().focus().setCellAttribute(name, value).run()) return;
  // prosemirror-tables 的 setCellAttr 在锚点格已等于目标值时会直接返回 false；
  // 混合多格选区时遍历补齐其余不同值的单元格。
  const sel = editor.state.selection;
  if (isCellSelection(sel) && typeof sel.forEachCell === "function") {
    const tr = editor.state.tr;
    let changed = false;
    sel.forEachCell((node, pos) => {
      if (name in node.attrs && node.attrs[name] !== value) {
        tr.setNodeMarkup(pos, null, { ...node.attrs, [name]: value });
        changed = true;
      }
    });
    if (changed) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  }
}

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
}

type OpenPanel = "convert" | "color" | "link" | null;

/**
 * 选中文字时浮出的格式工具条（Notion 对齐升级版）：
 * - 转换为 ▾（11 种顶级块互转）
 * - B / I / U / S / </> / 🔗（内联链接输入，非 window.prompt）
 * - A ▾（10 色文字色 + 10 色背景高亮，双主题自适应）
 * - 评论（行内选区锚定评论）
 */
export function BubbleToolbar({ editor, onCommentClick }: Props) {
  const [, setTick] = useState(0);
  const [panel, setPanel] = useState<OpenPanel>(null);
  const panelRef = useRef<OpenPanel>(null);
  panelRef.current = panel;
  const [linkDraft, setLinkDraft] = useState("");
  const savedRangeRef = useRef<{ from: number; to: number } | null>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);

  // 订阅选区与内容事务变化，保持激活态与当前块类型标签实时更新
  useEffect(() => {
    const onSelection = () => {
      setTick((n) => n + 1);
      const sel = editor.state.selection;
      if (isCellSelection(sel)) {
        if (panelRef.current === "convert" || panelRef.current === "link") {
          setPanel(null);
        }
        return;
      }
      if (sel.empty && panelRef.current !== "link") {
        setPanel(null);
      }
    };
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean; selectionSet: boolean; storedMarksSet: boolean } }) => {
      if (transaction.docChanged || transaction.selectionSet || transaction.storedMarksSet) {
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

  const cellSelMode = isCellSelection(editor.state.selection);

  // 当前选区所在顶层块类型
  const { $from } = editor.state.selection;
  const topNode = $from.depth >= 1 ? $from.node(1) : null;
  const activeBlockType = getBlockTargetType(topNode);
  const activeBlockLabel =
    BLOCK_TRANSFORM_OPTIONS.find((o) => o.id === activeBlockType)?.shortLabel ?? "正文";

  const activeTextColor = (editor.getAttributes("textStyle")["color"] as string | undefined) ?? null;
  const activeHighlightColor = (editor.getAttributes("highlight")["color"] as string | undefined) ?? null;
  const activeCellBgColor =
    (editor.getAttributes("tableCell")["backgroundColor"] as string | undefined) ||
    (editor.getAttributes("tableHeader")["backgroundColor"] as string | undefined) ||
    null;
  const activeBgColor = cellSelMode ? activeCellBgColor : activeHighlightColor;

  const rawCellAlign =
    (editor.getAttributes("tableCell")["align"] as string | undefined) ||
    (editor.getAttributes("tableHeader")["align"] as string | undefined) ||
    null;
  const activeCellAlign: CellAlign =
    rawCellAlign === "center" || rawCellAlign === "right" ? rawCellAlign : "left";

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
      if (isCellSelection(state.selection)) return true;
      return (
        isTextSelection(state.selection) &&
        !state.selection.empty &&
        state.doc.textBetween(from, to).length > 0 &&
        !editor.isActive("codeBlock")
      );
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
          aria-label={cellSelMode ? "单元格批量格式工具条" : "文本格式工具条"}
        >
          {/* 转换为 ▾（单元格多选态隐藏，避免误替换整张表格） */}
          {!cellSelMode && (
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
              <button
                type="button"
                className={styles.btn}
                data-active={activeCellAlign === "left"}
                onMouseDown={keepFocus(() => applyCellAttribute(editor, "align", "left"))}
                title="左对齐"
                aria-label="左对齐"
                data-testid="bubble-align-left"
              >
                <AlignLeftIcon />
              </button>
              <button
                type="button"
                className={styles.btn}
                data-active={activeCellAlign === "center"}
                onMouseDown={keepFocus(() => applyCellAttribute(editor, "align", "center"))}
                title="居中"
                aria-label="居中"
                data-testid="bubble-align-center"
              >
                <AlignCenterIcon />
              </button>
              <button
                type="button"
                className={styles.btn}
                data-active={activeCellAlign === "right"}
                onMouseDown={keepFocus(() => applyCellAttribute(editor, "align", "right"))}
                title="右对齐"
                aria-label="右对齐"
                data-testid="bubble-align-right"
              >
                <AlignRightIcon />
              </button>
            </>
          )}

          <span className={styles.divider} aria-hidden />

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

          {canMergeCells && (
            <>
              <span className={styles.divider} aria-hidden />
              <button
                type="button"
                className={styles.dropdownBtn}
                onMouseDown={keepFocus(() => editor.chain().focus().mergeCells().run())}
                title="合并选中的单元格"
                aria-label="合并单元格"
                data-testid="bubble-merge-cells"
              >
                <MergeCellsIcon />
                <span>合并单元格</span>
              </button>
            </>
          )}

          {canSplitCell && (
            <>
              <span className={styles.divider} aria-hidden />
              <button
                type="button"
                className={styles.dropdownBtn}
                onMouseDown={keepFocus(() => editor.chain().focus().splitCell().run())}
                title="拆分合并的单元格"
                aria-label="拆分单元格"
                data-testid="bubble-split-cell"
              >
                <SplitCellIcon />
                <span>拆分单元格</span>
              </button>
            </>
          )}

          {!cellSelMode && onCommentClick && (
            <>
              <span className={styles.divider} aria-hidden />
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
            </>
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

function AlignLeftIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="15" y2="12" />
      <line x1="3" y1="18" x2="18" y2="18" />
    </svg>
  );
}

function AlignCenterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="6" y1="12" x2="18" y2="12" />
      <line x1="4" y1="18" x2="20" y2="18" />
    </svg>
  );
}

function AlignRightIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="9" y1="12" x2="21" y2="12" />
      <line x1="6" y1="18" x2="21" y2="18" />
    </svg>
  );
}

function MergeCellsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M8 12h8" />
      <path d="m11 9-3 3 3 3" />
      <path d="m13 9 3 3-3 3" />
    </svg>
  );
}

function SplitCellIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="12" y1="4" x2="12" y2="20" />
      <path d="m9 9-3 3 3 3" />
      <path d="m15 9 3 3-3 3" />
    </svg>
  );
}
