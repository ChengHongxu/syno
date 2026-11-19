import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import {
  CODE_LANGUAGES,
  LOWLIGHT_REFRESH_META,
  ensureLowlightLoaded,
} from "@syno/editor";
import styles from "./CodeBlockView.module.css";

function languageLabel(value: string): string {
  const norm = value.trim().toLowerCase();
  const hit = CODE_LANGUAGES.find(
    (opt) =>
      opt.value === norm ||
      opt.aliases?.some((a) => a.toLowerCase() === norm),
  );
  if (hit) return hit.label;
  return norm || "自动识别";
}

export function CodeBlockView({ node, updateAttributes, editor }: NodeViewProps) {
  const language = String(node.attrs["language"] ?? "");
  const wrap = Boolean(node.attrs["wrap"]);
  const editable = editor.isEditable;

  const [langMenu, setLangMenu] = useState<{ left: number; top: number } | null>(null);
  const [search, setSearch] = useState("");
  const [copied, setCopied] = useState(false);
  const langBtnRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const toggleLangMenu = (trigger: HTMLElement | null) => {
    setLangMenu((cur) => {
      if (cur) return null;
      const rect = trigger?.getBoundingClientRect();
      if (!rect) return { left: 16, top: 80 };
      const popW = 210;
      const popH = 264;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = rect.left;
      let top = rect.bottom + 4;
      if (left + popW > vw - 12) left = vw - popW - 12;
      if (left < 12) left = 12;
      if (top + popH > vh - 12) top = Math.max(12, rect.top - popH - 4);
      return { left, top };
    });
  };

  // 确保代码块挂载后 lowlight 语法包已加载并刷新高亮
  useEffect(() => {
    let alive = true;
    void ensureLowlightLoaded().then(() => {
      if (alive && !editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta(LOWLIGHT_REFRESH_META, true));
      }
    });
    return () => {
      alive = false;
    };
  }, [editor]);

  useEffect(() => () => { window.clearTimeout(copyTimerRef.current); }, []);

  useEffect(() => {
    if (!langMenu) return;
    const id = window.requestAnimationFrame(() => searchRef.current?.focus());
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (dropdownRef.current?.contains(t) || langBtnRef.current?.contains(t)) return;
      setLangMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLangMenu(null);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(id);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [langMenu]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return CODE_LANGUAGES;
    return CODE_LANGUAGES.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        opt.aliases?.some((a) => a.toLowerCase().includes(q)),
    );
  }, [search]);

  const selectLanguage = (val: string) => {
    updateAttributes({ language: val || null });
    setLangMenu(null);
    setSearch("");
    // 立即刷新语法高亮 Decoration，避免光标不在代码块内时未重算
    void ensureLowlightLoaded().then(() => {
      if (!editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta(LOWLIGHT_REFRESH_META, true));
      }
    });
    if (!editor.isDestroyed) {
      editor.view.dispatch(editor.state.tr.setMeta(LOWLIGHT_REFRESH_META, true));
    }
  };

  const copyCode = async () => {
    const text = node.textContent;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 无剪贴板权限时的轻量降级
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <NodeViewWrapper
      className={styles.block}
      data-type="code-block"
      data-language={language || undefined}
      data-wrap={wrap ? "true" : undefined}
    >
      <div className={styles.toolbar} contentEditable={false}>
        <div className={styles.langWrap}>
          <button
            ref={langBtnRef}
            type="button"
            className={styles.langBtn}
            disabled={!editable}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!editable) return;
              toggleLangMenu(e.currentTarget);
            }}
            aria-label="选择代码语言"
            aria-expanded={langMenu !== null}
            data-testid="code-lang-btn"
          >
            <span>{languageLabel(language)}</span>
            {editable && <ChevronDownIcon />}
          </button>

          {langMenu &&
            createPortal(
              <div
                ref={dropdownRef}
                className={styles.dropdown}
                style={{ left: langMenu.left, top: langMenu.top }}
                role="listbox"
                aria-label="代码语言列表"
                onMouseDown={(e) => e.stopPropagation()}
              >
                <input
                  ref={searchRef}
                  type="text"
                  className={styles.searchInput}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && filtered.length > 0) {
                      e.preventDefault();
                      selectLanguage(filtered[0]!.value);
                    }
                  }}
                  placeholder="搜索语言…"
                  aria-label="搜索代码语言"
                />
                <div className={styles.langList}>
                  {filtered.length === 0 ? (
                    <div className={styles.empty}>无匹配语言</div>
                  ) : (
                    filtered.map((opt) => (
                      <button
                        key={opt.value || "auto"}
                        type="button"
                        role="option"
                        aria-selected={opt.value === language}
                        className={styles.langItem}
                        data-active={opt.value === language ? "true" : undefined}
                        data-lang-value={opt.value}
                        onClick={() => selectLanguage(opt.value)}
                      >
                        <span>{opt.label}</span>
                        {opt.value === language && <span className={styles.check}>✓</span>}
                      </button>
                    ))
                  )}
                </div>
              </div>,
              document.body,
            )}
        </div>

        <div className={styles.actions}>
          {editable && (
            <button
              type="button"
              className={styles.actionBtn}
              data-active={wrap ? "true" : undefined}
              aria-pressed={wrap}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                updateAttributes({ wrap: !wrap });
              }}
              title="切换自动换行"
              data-testid="code-wrap-btn"
            >
              自动换行
            </button>
          )}
          <button
            type="button"
            className={styles.actionBtn}
            data-copied={copied ? "true" : undefined}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void copyCode();
            }}
            title="复制代码"
            data-testid="code-copy-btn"
          >
            {copied ? "已复制 ✓" : "复制"}
          </button>
        </div>
      </div>

      <pre className={styles.pre} data-wrap={wrap ? "true" : undefined}>
        <code className={styles.code}>
          <NodeViewContent />
        </code>
      </pre>
    </NodeViewWrapper>
  );
}

function ChevronDownIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}
