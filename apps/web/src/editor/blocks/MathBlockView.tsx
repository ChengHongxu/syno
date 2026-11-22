import { useEffect, useRef, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { renderLatexToHtml } from "./katexLoader.ts";
import { MathIcon } from "../../components/icons.tsx";
import { formatShortcut } from "../../lib/shortcuts.ts";
import styles from "./MathBlockView.module.css";

function useKatexHtml(latex: string, displayMode: boolean) {
  const [html, setHtml] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = latex.trim();
    if (!trimmed) {
      setHtml("");
      setError(null);
      return;
    }
    let cancelled = false;
    renderLatexToHtml(trimmed, displayMode)
      .then((rendered) => {
        if (!cancelled) {
          setHtml(rendered);
          setError(null);
        }
      })
      .catch(() => {
        if (!cancelled) setError("公式渲染器加载失败");
      });
    return () => {
      cancelled = true;
    };
  }, [latex, displayMode]);

  return { html, error };
}

/** 块级数学公式节点视图（按需懒加载 KaTeX） */
export function MathBlockView({
  node,
  getPos,
  updateAttributes,
  selected,
  editor,
}: NodeViewProps) {
  const savedLatex = typeof node.attrs["latex"] === "string" ? node.attrs["latex"] : "";
  const [editing, setEditing] = useState(() => !savedLatex && editor.isEditable);
  const [draft, setDraft] = useState(savedLatex);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editing) setDraft(savedLatex);
  }, [savedLatex, editing]);

  useEffect(() => {
    if (editing) {
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editing]);

  const activeLatex = editing ? draft : savedLatex;
  const { html, error } = useKatexHtml(activeLatex, true);

  const commit = () => {
    updateAttributes({ latex: draft.trim() });
    setEditing(false);
    window.requestAnimationFrame(() => {
      if (editor.isDestroyed) return;
      const pos = typeof getPos === "function" ? getPos() : undefined;
      if (typeof pos === "number") {
        const after = pos + node.nodeSize;
        const $after = editor.state.doc.resolve(Math.min(after, editor.state.doc.content.size));
        if (!$after.nodeAfter || !$after.nodeAfter.isTextblock) {
          editor.chain().focus().insertContentAt(after, { type: "paragraph" }).run();
        } else {
          editor.chain().focus().setTextSelection(after + 1).run();
        }
      } else {
        editor.commands.focus();
      }
    });
  };

  const cancel = () => {
    setDraft(savedLatex);
    setEditing(false);
    window.requestAnimationFrame(() => {
      if (!editor.isDestroyed) editor.commands.focus();
    });
  };

  return (
    <NodeViewWrapper
      as="div"
      className={styles.blockWrap}
      data-type="math-block"
      data-testid="math-block"
      data-latex={savedLatex}
      data-selected={selected ? "true" : undefined}
      contentEditable={false}
    >
      <div
        className={styles.blockCard}
        data-editing={editing ? "true" : undefined}
        data-block-interactive="true"
        role="button"
        tabIndex={0}
        aria-label="编辑数学公式块"
        onClick={() => {
          if (!editor.isEditable) return;
          setDraft(savedLatex);
          setEditing(true);
        }}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && editor.isEditable) {
            e.preventDefault();
            setDraft(savedLatex);
            setEditing(true);
          }
        }}
      >
        {html ? (
          <div
            className={styles.blockRendered}
            data-testid="math-block-rendered"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          <span className={styles.blockPlaceholder}>
            <MathIcon size={16} />
            <span>点击输入 LaTeX 数学公式（如 \int_0^\infty e^{"{-x^2}"}\,dx）</span>
          </span>
        )}
        {editor.isEditable && !editing && (
          <span className={styles.editBadge}>点击编辑公式</span>
        )}
      </div>

      {editing && editor.isEditable && (
        <div
          className={styles.editorBox}
          data-block-interactive="true"
          data-testid="math-block-editor"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <textarea
            ref={inputRef}
            className={styles.editorInput}
            data-testid="math-block-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                commit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancel();
              }
            }}
            placeholder="输入 LaTeX 公式，例如 E = mc^2 或 \sum_{i=1}^{n} i = \frac{n(n+1)}{2}"
            aria-label="LaTeX 公式内容"
            spellCheck={false}
          />
          {error && <div className={styles.errMsg}>{error}</div>}
          <div className={styles.editorFooter}>
            <span className={styles.editorHint}>
              {`${formatShortcut("Mod+Enter")} 完成 · ${formatShortcut("Esc")} 取消`}
            </span>
            <div className={styles.editorActions}>
              <button type="button" className={styles.btnGhost} onClick={cancel}>
                取消
              </button>
              <button
                type="button"
                className={styles.btnPrimary}
                data-testid="math-block-done"
                onClick={commit}
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </NodeViewWrapper>
  );
}

/** 行内数学公式节点视图（支持点击弹层编辑与 `$...$` 自动转换） */
export function InlineMathView({
  node,
  updateAttributes,
  deleteNode,
  selected,
  editor,
}: NodeViewProps) {
  const savedLatex = typeof node.attrs["latex"] === "string" ? node.attrs["latex"] : "";
  const [editing, setEditing] = useState(() => !savedLatex && editor.isEditable);
  const [draft, setDraft] = useState(savedLatex);
  const inputRef = useRef<HTMLInputElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing) setDraft(savedLatex);
  }, [savedLatex, editing]);

  useEffect(() => {
    if (!editing) return;
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    const onDown = (e: PointerEvent) => {
      if (!popRef.current?.contains(e.target as Node)) {
        const next = draft.trim();
        if (next) {
          updateAttributes({ latex: next });
        } else if (!savedLatex) {
          deleteNode();
        }
        setEditing(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [editing, draft, savedLatex, updateAttributes, deleteNode]);

  const activeLatex = editing ? draft : savedLatex;
  const { html } = useKatexHtml(activeLatex, false);

  const commit = () => {
    const next = draft.trim();
    if (!next) {
      deleteNode();
    } else {
      updateAttributes({ latex: next });
    }
    setEditing(false);
    window.requestAnimationFrame(() => {
      if (!editor.isDestroyed) editor.commands.focus();
    });
  };

  return (
    <NodeViewWrapper
      as="span"
      className={styles.inlineWrap}
      data-type="inline-math"
      data-testid="inline-math"
      data-latex={savedLatex}
      data-selected={selected ? "true" : undefined}
      contentEditable={false}
    >
      <span
        className={html ? styles.inlineChip : styles.inlineEmpty}
        data-block-interactive="true"
        role="button"
        tabIndex={0}
        title="点击编辑行内公式"
        onClick={(e) => {
          e.stopPropagation();
          if (!editor.isEditable) return;
          setDraft(savedLatex);
          setEditing(true);
        }}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && editor.isEditable) {
            e.preventDefault();
            setDraft(savedLatex);
            setEditing(true);
          }
        }}
      >
        {html ? (
          <span
            data-testid="inline-math-rendered"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          "行内公式"
        )}
      </span>

      {editing && editor.isEditable && (
        <div
          ref={popRef}
          className={styles.inlinePopover}
          data-block-interactive="true"
          data-testid="inline-math-editor"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className={styles.inlinePopRow}>
            <input
              ref={inputRef}
              type="text"
              className={styles.inlineInput}
              data-testid="inline-math-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  commit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  if (!savedLatex) deleteNode();
                  setEditing(false);
                }
              }}
              placeholder="输入行内 LaTeX，如 E = mc^2"
              aria-label="行内 LaTeX 公式"
              spellCheck={false}
            />
            <button
              type="button"
              className={styles.btnPrimary}
              data-testid="inline-math-done"
              onClick={commit}
            >
              确定
            </button>
          </div>
          {html && (
            <div
              className={styles.inlinePreview}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )}
        </div>
      )}
    </NodeViewWrapper>
  );
}
