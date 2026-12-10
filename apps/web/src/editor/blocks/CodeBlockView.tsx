import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import {
  CODE_LANGUAGES,
  ensureLowlightLoaded,
  normalizeCodeLanguage,
} from "@syno/editor";
import type { MermaidTheme } from "./MermaidPreview.tsx";
import styles from "./CodeBlockView.module.css";

const LazyMermaidPreview = lazy(() =>
  import("./MermaidPreview.tsx").then((m) => ({ default: m.MermaidPreview })),
);

type MermaidViewMode = "preview" | "split" | "code";

const MERMAID_LANG_OPTION = {
  value: "mermaid",
  label: "Mermaid 图表",
  aliases: ["mmd", "diagram", "flowchart"],
} as const;

const AVAILABLE_LANGUAGES = CODE_LANGUAGES.some((opt) => opt.value === "mermaid")
  ? CODE_LANGUAGES
  : [...CODE_LANGUAGES, MERMAID_LANG_OPTION];

const LANGUAGE_LABEL_MAP = new Map<string, string>();
for (const opt of AVAILABLE_LANGUAGES) {
  if (opt.value) LANGUAGE_LABEL_MAP.set(opt.value.toLowerCase(), opt.label);
  if (opt.aliases) {
    for (const alias of opt.aliases) {
      LANGUAGE_LABEL_MAP.set(alias.toLowerCase(), opt.label);
    }
  }
}

function isMermaidLanguage(value: string): boolean {
  return normalizeCodeLanguage(value) === "mermaid";
}

function languageLabel(value: string): string {
  const raw = value.trim().toLowerCase();
  if (!raw) return "自动识别";
  const direct = LANGUAGE_LABEL_MAP.get(raw);
  if (direct) return direct;
  const norm = normalizeCodeLanguage(raw);
  if (norm) {
    const normHit = LANGUAGE_LABEL_MAP.get(norm);
    if (normHit) return normHit;
  }
  return raw;
}

export const CodeBlockView = memo(function CodeBlockView({
  node,
  updateAttributes,
  editor,
  getPos,
}: NodeViewProps) {
  const language = String(node.attrs["language"] ?? "");
  const isMermaid = isMermaidLanguage(language);
  const wrap = Boolean(node.attrs["wrap"]);
  const editable = editor.isEditable;

  const [mermaidMode, setMermaidMode] = useState<MermaidViewMode>(() =>
    node.textContent.trim().length > 0 ? "preview" : "split",
  );
  const [mermaidTheme, setMermaidTheme] = useState<MermaidTheme>("colorful");
  const [langMenu, setLangMenu] = useState<{ left: number; top: number } | null>(null);
  const [search, setSearch] = useState("");
  const [copied, setCopied] = useState(false);
  const langBtnRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const effectiveMermaidMode: MermaidViewMode = !editable ? "preview" : mermaidMode;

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

  const getCurrentText = () => {
    if (!editor.isDestroyed && typeof getPos === "function") {
      const pos = getPos();
      if (typeof pos === "number") {
        const cur = editor.state.doc.nodeAt(pos);
        if (cur) return cur.textContent;
      }
    }
    return node.textContent;
  };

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
    if (!q) return AVAILABLE_LANGUAGES;
    return AVAILABLE_LANGUAGES.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        opt.aliases?.some((a) => a.toLowerCase().includes(q)),
    );
  }, [search]);

  const selectLanguage = (val: string) => {
    updateAttributes({ language: val || null });
    if (isMermaidLanguage(val)) {
      setMermaidMode(getCurrentText().trim().length > 0 ? "preview" : "split");
    }
    setLangMenu(null);
    setSearch("");
    // updateAttributes 已产生 docChanged，由 lazyLowlightPlugin 仅增量重算本块；
    // 仅需确保 lowlight 语言包开始按需加载（首次加载完毕时由插件统一刷新一次）
    void ensureLowlightLoaded();
  };

  const copyCode = async () => {
    const text = getCurrentText();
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
      data-mermaid={isMermaid ? "true" : undefined}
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
                  name="codeLanguageSearch"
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
          {isMermaid && editable && (
            <div className={styles.segmented} role="group" aria-label="Mermaid 视图模式">
              {(
                [
                  ["preview", "预览"],
                  ["split", "分栏"],
                  ["code", "源码"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={styles.segBtn}
                  data-active={effectiveMermaidMode === mode ? "true" : undefined}
                  aria-pressed={effectiveMermaidMode === mode}
                  data-testid={`mermaid-mode-${mode}`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMermaidMode(mode);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {isMermaid && effectiveMermaidMode !== "code" && (
            <button
              type="button"
              className={styles.themeToggleBtn}
              data-theme-mode={mermaidTheme}
              aria-pressed={mermaidTheme === "colorful"}
              data-testid="mermaid-theme-toggle"
              title={mermaidTheme === "colorful" ? "当前为多彩主题，点击切换极简" : "当前为极简主题，点击切换多彩"}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMermaidTheme((prev) => (prev === "colorful" ? "neutral" : "colorful"));
              }}
            >
              <span className={styles.themeDot} aria-hidden="true" />
              <span>{mermaidTheme === "colorful" ? "多彩" : "极简"}</span>
            </button>
          )}

          {editable && (!isMermaid || effectiveMermaidMode !== "preview") && (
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

      <div
        className={styles.body}
        data-mermaid-mode={isMermaid ? effectiveMermaidMode : undefined}
      >
        <pre
          className={styles.pre}
          data-wrap={wrap ? "true" : undefined}
          data-hidden={isMermaid && effectiveMermaidMode === "preview" ? "true" : undefined}
        >
          <code className={styles.code}>
            <NodeViewContent />
          </code>
        </pre>

        {isMermaid && (
          <div
            className={styles.mermaidPane}
            contentEditable={false}
            data-hidden={effectiveMermaidMode === "code" ? "true" : undefined}
          >
            <Suspense fallback={<div className={styles.mermaidLoading}>加载图表预览…</div>}>
              <LazyMermaidPreview
                source={node.textContent}
                theme={mermaidTheme}
                editable={editable}
                onRequestEdit={() => setMermaidMode("split")}
              />
            </Suspense>
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
});

function ChevronDownIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}
