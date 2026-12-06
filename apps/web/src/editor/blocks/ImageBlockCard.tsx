import { useEffect, useId, useRef, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import type { ImageAlign } from "@syno/editor";
import {
  acquireProtectedImageUrl,
  getImageRuntimeToken,
  isProtectedFileUrl,
  requestImagePicker,
  subscribeImageRuntimeToken,
} from "./imageUpload.ts";
import styles from "./ImageBlockView.module.css";

const MIN_WIDTH = 20;
const MAX_WIDTH = 100;
const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:|\/(?!\/))/i;

function clampWidth(pct: number): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(pct)));
}

export default function ImageBlockCard({
  node,
  updateAttributes,
  deleteNode,
  selected,
  editor,
  getPos,
}: NodeViewProps) {
  const uid = useId();
  const src = String(node.attrs["src"] ?? "");
  const alt = String(node.attrs["alt"] ?? "");
  const href = typeof node.attrs["href"] === "string" ? node.attrs["href"].trim() : "";
  const imgTitle = typeof node.attrs["title"] === "string" ? node.attrs["title"] : "";
  const safeHref = SAFE_HREF_RE.test(href) ? href : "";
  const storedWidth = typeof node.attrs["width"] === "number" && node.attrs["width"] > 0
    ? (node.attrs["width"] as number)
    : null;
  const align = (node.attrs["align"] as ImageAlign) || "center";
  const caption = typeof node.attrs["caption"] === "string" ? node.attrs["caption"] : "";
  const editable = editor.isEditable;

  const [token, setToken] = useState<string>(() => getImageRuntimeToken());
  const [resolvedSrc, setResolvedSrc] = useState<string>(() =>
    isProtectedFileUrl(src) ? "" : src,
  );
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">(() =>
    isProtectedFileUrl(src) ? "loading" : src ? "ready" : "error",
  );
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [draftWidth, setDraftWidth] = useState<number | null>(null);
  const [captionDraft, setCaptionDraft] = useState(caption);
  const [editingCaption, setEditingCaption] = useState(false);

  const wrapperRef = useRef<HTMLDivElement>(null);
  const figureRef = useRef<HTMLElement>(null);

  useEffect(() => {
    setCaptionDraft(caption);
  }, [caption]);

  useEffect(() => {
    return subscribeImageRuntimeToken(() => {
      setToken(getImageRuntimeToken());
    });
  }, []);

  // 受保护文件（/api/files/*）带 Bearer / Cookie 拉取 Blob ObjectURL，避免 <img> 直接 401
  useEffect(() => {
    setNaturalSize(null);
    if (!src) {
      setResolvedSrc("");
      setLoadState("error");
      return;
    }
    if (!isProtectedFileUrl(src)) {
      setResolvedSrc(src);
      setLoadState("ready");
      return;
    }
    let cancelled = false;
    setLoadState("loading");
    const { promise, release } = acquireProtectedImageUrl(src, token);
    promise
      .then((blobUrl) => {
        if (cancelled) return;
        setResolvedSrc(blobUrl);
        setLoadState("ready");
      })
      .catch(() => {
        if (cancelled) return;
        setResolvedSrc("");
        setLoadState("error");
      });
    return () => {
      cancelled = true;
      release();
    };
  }, [src, token]);

  const activeWidth = draftWidth ?? storedWidth;
  const isBadge = Boolean(
    naturalSize &&
      naturalSize.h > 0 &&
      naturalSize.h <= 44 &&
      naturalSize.w > 0 &&
      naturalSize.w <= 320 &&
      activeWidth === null &&
      !caption,
  );
  const figureStyle: React.CSSProperties | undefined = activeWidth
    ? { width: activeWidth <= 100 ? `${activeWidth}%` : `${activeWidth}px` }
    : undefined;
  const linkTooltip = safeHref ? (imgTitle ? `${imgTitle} (${safeHref})` : safeHref) : undefined;
  const showCaption = Boolean(caption || (editable && (!isBadge || selected || editingCaption)));

  const openHref = (e: React.MouseEvent) => {
    if (!safeHref) return;
    e.preventDefault();
    e.stopPropagation();
    window.open(safeHref, "_blank", "noopener,noreferrer");
  };

  const handleImageClick = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!safeHref) return;
    if (!editable || e.metaKey || e.ctrlKey) {
      openHref(e);
    }
  };

  const startResize = (side: "left" | "right") => (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!editable) return;
    e.preventDefault();
    e.stopPropagation();

    const containerW = wrapperRef.current?.getBoundingClientRect().width ?? 0;
    const figureW = figureRef.current?.getBoundingClientRect().width ?? 0;
    if (containerW <= 0 || figureW <= 0) return;

    const startX = e.clientX;
    const startPct = storedWidth && storedWidth <= 100
      ? storedWidth
      : clampWidth((figureW / containerW) * 100);
    const multiplier = align === "center" ? 2 : 1;
    const sign = side === "right" ? 1 : -1;

    let latestPct = startPct;
    setDraftWidth(startPct);

    const onMove = (mv: PointerEvent) => {
      const dx = (mv.clientX - startX) * sign * multiplier;
      const nextPx = (startPct / 100) * containerW + dx;
      latestPct = clampWidth((nextPx / containerW) * 100);
      setDraftWidth(latestPct);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDraftWidth(null);
      updateAttributes({ width: latestPct });
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const commitCaption = () => {
    const clean = captionDraft.trim();
    setEditingCaption(false);
    if (clean !== caption) {
      updateAttributes({ caption: clean || null });
    }
  };

  const openReplace = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const pos = typeof getPos === "function" ? getPos() : undefined;
    if (typeof pos !== "number") return;
    const rect = e.currentTarget.getBoundingClientRect();
    requestImagePicker(editor, {
      from: pos,
      to: pos + node.nodeSize,
      replacePos: pos,
      anchorRect: { left: rect.left, top: rect.top, bottom: rect.bottom },
    });
  };

  return (
    <NodeViewWrapper
      ref={wrapperRef}
      className={styles.wrapper}
      data-type="image-block"
      data-align={align}
      data-width={activeWidth ?? undefined}
      data-sized={activeWidth !== null ? "true" : undefined}
      data-badge={isBadge ? "true" : undefined}
      data-linked={safeHref ? "true" : undefined}
      data-editable={editable ? "true" : "false"}
      data-selected={selected ? "true" : undefined}
      data-resizing={draftWidth !== null ? "true" : undefined}
      contentEditable={false}
    >
      <figure ref={figureRef} className={styles.figure} style={figureStyle}>
        <div className={styles.mediaBox}>
          {loadState === "loading" && (
            <div className={styles.placeholder}>正在加载图片…</div>
          )}
          {loadState === "error" && (
            <div className={styles.placeholder} data-broken="1">
              图片加载失败{alt ? `：${alt}` : ""}
            </div>
          )}
          {loadState === "ready" && resolvedSrc && (
            <img
              className={styles.img}
              src={resolvedSrc}
              alt={alt}
              title={imgTitle || undefined}
              draggable={false}
              onClick={handleImageClick}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onError={() => setLoadState("error")}
            />
          )}

          {safeHref && !isBadge && loadState === "ready" && (
            <a
              className={styles.linkBadge}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              title={linkTooltip}
              aria-label="打开图片链接"
              data-testid="image-link-badge"
              onClick={(e) => e.stopPropagation()}
            >
              <ExternalLinkMiniIcon />
              <span>打开链接</span>
            </a>
          )}

          {editable && (
            <>
              <div className={styles.toolbar} role="toolbar" aria-label="图片操作">
                {safeHref && (
                  <>
                    <button
                      type="button"
                      className={`${styles.toolBtn} ${styles.toolLink}`}
                      onClick={openHref}
                      title={linkTooltip}
                      aria-label="打开图片链接"
                      data-testid="image-open-link-btn"
                    >
                      打开链接
                    </button>
                    <span className={styles.toolDivider} aria-hidden />
                  </>
                )}
                <button
                  type="button"
                  className={styles.toolBtn}
                  data-active={align === "left" ? "true" : undefined}
                  onClick={() => updateAttributes({ align: "left" satisfies ImageAlign })}
                  title="左对齐"
                  aria-label="左对齐"
                >
                  左对齐
                </button>
                <button
                  type="button"
                  className={styles.toolBtn}
                  data-active={align === "center" ? "true" : undefined}
                  onClick={() => updateAttributes({ align: "center" satisfies ImageAlign })}
                  title="居中"
                  aria-label="居中"
                >
                  居中
                </button>
                <button
                  type="button"
                  className={styles.toolBtn}
                  data-active={align === "right" ? "true" : undefined}
                  onClick={() => updateAttributes({ align: "right" satisfies ImageAlign })}
                  title="右对齐"
                  aria-label="右对齐"
                >
                  右对齐
                </button>
                <span className={styles.toolDivider} aria-hidden />
                <button
                  type="button"
                  className={styles.toolBtn}
                  onClick={openReplace}
                  title="替换图片"
                  aria-label="替换图片"
                >
                  替换
                </button>
                <button
                  type="button"
                  className={`${styles.toolBtn} ${styles.toolDanger}`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    deleteNode();
                  }}
                  title="删除图片"
                  aria-label="删除图片"
                >
                  删除
                </button>
              </div>

              <button
                type="button"
                className={`${styles.resizeHandle} ${styles.resizeLeft}`}
                data-resize-handle="left"
                onPointerDown={startResize("left")}
                aria-label="拖拽调整图片左侧宽度"
                title="拖拽调整宽度"
              />
              <button
                type="button"
                className={`${styles.resizeHandle} ${styles.resizeRight}`}
                data-resize-handle="right"
                onPointerDown={startResize("right")}
                aria-label="拖拽调整图片右侧宽度"
                title="拖拽调整宽度"
              />
            </>
          )}

          {draftWidth !== null && (
            <div className={styles.widthBadge} aria-live="polite">
              {draftWidth}%
            </div>
          )}
        </div>

        {showCaption && (
          <figcaption
            className={styles.captionWrap}
            data-empty={!caption && !editingCaption ? "true" : undefined}
          >
            {editable ? (
              <input
                id={`image-caption-${uid}`}
                name="imageCaption"
                type="text"
                size={1}
                className={styles.captionInput}
                value={captionDraft}
                placeholder="添加图注…"
                aria-label="图片图注"
                data-testid="image-caption-input"
                onFocus={() => setEditingCaption(true)}
                onChange={(e) => setCaptionDraft(e.target.value)}
                onBlur={commitCaption}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.currentTarget.blur();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setCaptionDraft(caption);
                    setEditingCaption(false);
                    e.currentTarget.blur();
                  }
                }}
              />
            ) : (
              caption && <span className={styles.captionText}>{caption}</span>
            )}
          </figcaption>
        )}
      </figure>
    </NodeViewWrapper>
  );
}

function ExternalLinkMiniIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  );
}
