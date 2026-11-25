import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { renderMermaidSvg } from "./peleLoader.ts";
import styles from "./MermaidPreview.module.css";

export type MermaidTheme = "colorful" | "neutral";

export interface MermaidPreviewProps {
  source: string;
  theme?: MermaidTheme;
  editable?: boolean;
  onRequestEdit?: () => void;
}

const RENDER_DEBOUNCE_MS = 180;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const ZOOM_STEP = 0.25;

const DIAGRAM_LABELS: Record<string, string> = {
  flowchart: "流程图",
  sequence: "序列图",
  pie: "饼图",
  class: "类图",
  state: "状态图",
  er: "ER 图",
  gantt: "甘特图",
  git: "Git 分支图",
  mindmap: "思维导图",
  timeline: "时间线",
  quadrant: "象限图",
  xychart: "折线 / 柱状图",
  sankey: "桑基图",
  kanban: "看板图",
  journey: "用户旅程图",
};

function resolveEditorFonts(): { fontFamily?: string; fontFamilyMono?: string } {
  if (typeof window === "undefined" || typeof document === "undefined") return {};
  const computed = window.getComputedStyle(document.documentElement);
  const fontFamily = computed.getPropertyValue("--font-ui").trim() || undefined;
  const fontFamilyMono = computed.getPropertyValue("--font-mono").trim() || undefined;
  return { fontFamily, fontFamilyMono };
}

function parseSvgNaturalWidth(svg: string): number | null {
  const widthMatch = /\bwidth="(\d+(?:\.\d+)?)"/.exec(svg);
  if (widthMatch) {
    const w = Number(widthMatch[1]);
    if (Number.isFinite(w) && w > 0) return w;
  }
  const vbMatch = /\bviewBox="[\d.-]+\s+[\d.-]+\s+(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?"/.exec(svg);
  if (vbMatch) {
    const w = Number(vbMatch[1]);
    if (Number.isFinite(w) && w > 0) return w;
  }
  return null;
}

function ZoomOutIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function ZoomInIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

export function MermaidPreview({
  source,
  theme = "colorful",
  editable = false,
  onRequestEdit,
}: MermaidPreviewProps) {
  const rawId = useId();
  const idPrefix = `pele-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}-`;
  const wrapRef = useRef<HTMLDivElement>(null);

  const [svg, setSvg] = useState("");
  const [diagramType, setDiagramType] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => source.trim().length > 0);
  const [maxWidth, setMaxWidth] = useState<number | undefined>(undefined);
  const [zoom, setZoom] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [modalZoom, setModalZoom] = useState(1);
  const hasRenderedOnceRef = useRef(false);

  // 按容器宽度自适应（量化至 40px 步长，避免拖拽窗口时频繁重渲染）
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = (width: number) => {
      if (width < 120) return;
      const usable = Math.max(240, Math.floor((width - 32) / 40) * 40);
      setMaxWidth((prev) => (prev === usable ? prev : usable));
    };
    measure(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === "number") measure(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const trimmed = source.trim();
    if (!trimmed) {
      hasRenderedOnceRef.current = true;
      setSvg("");
      setDiagramType("");
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    const delay = hasRenderedOnceRef.current ? RENDER_DEBOUNCE_MS : 0;

    const runRender = () => {
      hasRenderedOnceRef.current = true;
      if (!svg) setLoading(true);
      const { fontFamily, fontFamilyMono } = resolveEditorFonts();
      void renderMermaidSvg(trimmed, {
        maxWidth,
        fontFamily,
        fontFamilyMono,
        idPrefix,
      }).then((res) => {
        if (cancelled) return;
        setLoading(false);
        if ("error" in res) {
          setError(res.error);
        } else {
          setSvg(res.svg);
          setDiagramType(res.diagramType);
          setError(null);
        }
      });
    };

    if (delay === 0) {
      runRender();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(runRender, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source, maxWidth, idPrefix]);

  // 全屏灯箱按 Esc 关闭
  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreen]);

  const naturalWidth = useMemo(() => (svg ? parseSvgNaturalWidth(svg) : null), [svg]);

  const adjustZoom = useCallback((delta: number) => {
    setZoom((z) => {
      const next = Math.round((z + delta) * 100) / 100;
      return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    });
  }, []);

  const adjustModalZoom = useCallback((delta: number) => {
    setModalZoom((z) => {
      const next = Math.round((z + delta) * 100) / 100;
      return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    });
  }, []);

  const downloadSvg = useCallback(() => {
    if (!svg) return;
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `mermaid-${diagramType || "diagram"}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [svg, diagramType]);

  const trimmed = source.trim();
  const diagramLabel = (diagramType && DIAGRAM_LABELS[diagramType]) || "Mermaid 图表";

  if (!trimmed) {
    return (
      <div ref={wrapRef} className={styles.wrap} data-testid="mermaid-preview">
        <div className={styles.empty} data-testid="mermaid-empty">
          <span>输入 Mermaid 图表代码，例如 flowchart TD...</span>
          {editable && onRequestEdit && (
            <button
              type="button"
              className={styles.editBtn}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onRequestEdit();
              }}
            >
              编辑源码
            </button>
          )}
        </div>
      </div>
    );
  }

  const inlineSvgStyle =
    zoom !== 1 && naturalWidth
      ? { width: `${Math.round(naturalWidth * zoom)}px` }
      : undefined;

  const modalSvgStyle =
    naturalWidth
      ? { width: `${Math.round(naturalWidth * modalZoom)}px` }
      : undefined;

  return (
    <div ref={wrapRef} className={styles.wrap} data-testid="mermaid-preview">
      {error && (
        <div className={styles.errorBanner} role="alert" data-testid="mermaid-error">
          <div className={styles.errorTitle}>Mermaid 语法有误</div>
          <pre className={styles.errorDetail}>{error}</pre>
        </div>
      )}

      {loading && !svg && !error && (
        <div className={styles.loading}>正在渲染图表…</div>
      )}

      {svg && (
        <div className={styles.stage} data-zoomed={zoom !== 1 ? "true" : undefined}>
          <div
            className={styles.canvas}
            data-mermaid-theme={theme}
            data-diagram-type={diagramType || undefined}
            data-stale={error ? "true" : undefined}
            data-zoomed={zoom !== 1 ? "true" : undefined}
            data-testid="mermaid-svg"
            onDoubleClick={(e) => {
              if (!editable || !onRequestEdit) return;
              if ((e.target as HTMLElement | null)?.closest("a")) return;
              e.preventDefault();
              e.stopPropagation();
              onRequestEdit();
            }}
          >
            <div
              className={styles.svgHost}
              style={inlineSvgStyle}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          </div>

          <div className={styles.floatBar} role="toolbar" aria-label="图表缩放与全屏">
            <button
              type="button"
              className={styles.floatBtn}
              disabled={zoom <= MIN_ZOOM}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                adjustZoom(-ZOOM_STEP);
              }}
              title="缩小"
              aria-label="缩小图表"
              data-testid="mermaid-zoom-out"
            >
              <ZoomOutIcon />
            </button>
            <button
              type="button"
              className={styles.floatPctBtn}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setZoom(1);
              }}
              title="重置缩放至 100%"
              aria-label="重置缩放"
              data-testid="mermaid-zoom-reset"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className={styles.floatBtn}
              disabled={zoom >= MAX_ZOOM}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                adjustZoom(ZOOM_STEP);
              }}
              title="放大"
              aria-label="放大图表"
              data-testid="mermaid-zoom-in"
            >
              <ZoomInIcon />
            </button>
            <span className={styles.floatSep} aria-hidden="true" />
            <button
              type="button"
              className={styles.floatBtn}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setModalZoom(1);
                setFullscreen(true);
              }}
              title="全屏查看"
              aria-label="全屏查看图表"
              data-testid="mermaid-fullscreen-btn"
            >
              <ExpandIcon />
            </button>
          </div>
        </div>
      )}

      {fullscreen &&
        svg &&
        createPortal(
          <div
            className={styles.modalBackdrop}
            role="dialog"
            aria-modal="true"
            aria-label={`${diagramLabel}全屏预览`}
            data-testid="mermaid-fullscreen-modal"
            onClick={(e) => {
              if (e.target === e.currentTarget) setFullscreen(false);
            }}
          >
            <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
              <div className={styles.modalHeader}>
                <span className={styles.modalTitle}>{diagramLabel}</span>
                <div className={styles.modalControls}>
                  <button
                    type="button"
                    className={styles.modalBtn}
                    disabled={modalZoom <= MIN_ZOOM}
                    onClick={() => adjustModalZoom(-ZOOM_STEP)}
                    title="缩小"
                    aria-label="缩小图表"
                  >
                    <ZoomOutIcon />
                  </button>
                  <button
                    type="button"
                    className={styles.modalPctBtn}
                    onClick={() => setModalZoom(1)}
                    title="重置缩放"
                  >
                    {Math.round(modalZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className={styles.modalBtn}
                    disabled={modalZoom >= MAX_ZOOM}
                    onClick={() => adjustModalZoom(ZOOM_STEP)}
                    title="放大"
                    aria-label="放大图表"
                  >
                    <ZoomInIcon />
                  </button>
                  <span className={styles.floatSep} aria-hidden="true" />
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={downloadSvg}
                    title="下载 SVG 矢量图"
                    data-testid="mermaid-download-svg"
                  >
                    <DownloadIcon />
                    <span>导出 SVG</span>
                  </button>
                  <button
                    type="button"
                    className={styles.modalBtn}
                    onClick={() => setFullscreen(false)}
                    title="关闭 (Esc)"
                    aria-label="关闭全屏预览"
                    data-testid="mermaid-fullscreen-close"
                  >
                    <CloseIcon />
                  </button>
                </div>
              </div>
              <div className={styles.modalViewport}>
                <div
                  className={styles.canvas}
                  data-mermaid-theme={theme}
                  data-diagram-type={diagramType || undefined}
                  data-zoomed="true"
                >
                  <div
                    className={styles.svgHost}
                    style={modalSvgStyle}
                    dangerouslySetInnerHTML={{ __html: svg }}
                  />
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
