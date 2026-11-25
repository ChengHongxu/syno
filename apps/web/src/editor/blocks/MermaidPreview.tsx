import { useEffect, useId, useRef, useState } from "react";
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

function resolveEditorFonts(): { fontFamily?: string; fontFamilyMono?: string } {
  if (typeof window === "undefined" || typeof document === "undefined") return {};
  const computed = window.getComputedStyle(document.documentElement);
  const fontFamily = computed.getPropertyValue("--font-ui").trim() || undefined;
  const fontFamilyMono = computed.getPropertyValue("--font-mono").trim() || undefined;
  return { fontFamily, fontFamilyMono };
}

export function MermaidPreview({
  source,
  theme = "colorful",
  editable = false,
  onRequestEdit,
}: MermaidPreviewProps) {
  const rawId = useId();
  const idPrefix = `pele-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}-`;

  const [svg, setSvg] = useState("");
  const [diagramType, setDiagramType] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => source.trim().length > 0);
  const hasRenderedOnceRef = useRef(false);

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
  }, [source, idPrefix]);

  const trimmed = source.trim();

  if (!trimmed) {
    return (
      <div className={styles.wrap} data-testid="mermaid-preview">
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

  return (
    <div className={styles.wrap} data-testid="mermaid-preview">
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
        <div
          className={styles.canvas}
          data-mermaid-theme={theme}
          data-diagram-type={diagramType || undefined}
          data-stale={error ? "true" : undefined}
          data-testid="mermaid-svg"
          onDoubleClick={(e) => {
            if (!editable || !onRequestEdit) return;
            if ((e.target as HTMLElement | null)?.closest("a")) return;
            e.preventDefault();
            e.stopPropagation();
            onRequestEdit();
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
    </div>
  );
}
