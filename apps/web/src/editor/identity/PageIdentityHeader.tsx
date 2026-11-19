import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  acquireProtectedImageUrl,
  isProtectedFileUrl,
} from "../blocks/imageUpload.ts";
import {
  clampCoverPositionY,
  serializePageCover,
  type PageCover,
} from "../../lib/page-identity.ts";
import styles from "./PageIdentityHeader.module.css";

const IconPicker = lazy(() => import("./IconPicker.tsx"));
const CoverPicker = lazy(() => import("./CoverPicker.tsx"));

interface CoverBannerProps {
  token: string;
  cover: PageCover | null;
  readOnly?: boolean;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  onUpdateCover: (cover: PageCover | null) => void;
}

export function PageCoverBanner({
  token,
  cover,
  readOnly = false,
  pickerOpen,
  onPickerOpenChange,
  onUpdateCover,
}: CoverBannerProps) {
  const [resolvedUrl, setResolvedUrl] = useState<string>("");
  const [imgState, setImgState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [repositioning, setRepositioning] = useState(false);
  const [draftPosY, setDraftPosY] = useState<number>(cover?.positionY ?? 50);
  const dragRef = useRef<{ startY: number; startPos: number; height: number } | null>(null);
  const bannerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraftPosY(cover?.positionY ?? 50);
    setRepositioning(false);
  }, [cover?.value, cover?.type, cover?.positionY]);

  useEffect(() => {
    if (!cover || cover.type !== "url") {
      setResolvedUrl("");
      setImgState("idle");
      return;
    }
    if (!isProtectedFileUrl(cover.value)) {
      setResolvedUrl(cover.value);
      setImgState("ready");
      return;
    }
    let cancelled = false;
    setImgState("loading");
    const { promise, release } = acquireProtectedImageUrl(cover.value, token);
    promise
      .then((blobUrl) => {
        if (cancelled) return;
        setResolvedUrl(blobUrl);
        setImgState("ready");
      })
      .catch(() => {
        if (cancelled) return;
        setResolvedUrl("");
        setImgState("error");
      });
    return () => {
      cancelled = true;
      release();
    };
  }, [cover, token]);

  if (!cover) return null;

  const activePosY = repositioning ? draftPosY : cover.positionY;

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!repositioning) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const rect = bannerRef.current?.getBoundingClientRect();
    dragRef.current = {
      startY: e.clientY,
      startPos: draftPosY,
      height: Math.max(rect?.height ?? 210, 80),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    // 向下拖动图片内容 = object-position 百分比减小（与 Notion 直觉一致）
    const deltaPct = ((drag.startY - e.clientY) / drag.height) * 100;
    setDraftPosY(clampCoverPositionY(drag.startPos + deltaPct));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <div
      ref={bannerRef}
      className={styles.coverBanner}
      data-testid="page-cover-banner"
      data-cover-type={cover.type}
      data-repositioning={repositioning ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      {cover.type === "url" ? (
        imgState === "error" ? (
          <div className={styles.coverFallback}>封面图片加载失败</div>
        ) : resolvedUrl ? (
          <img
            src={resolvedUrl}
            alt="页面封面"
            className={styles.coverImg}
            style={{ objectPosition: `50% ${activePosY}%` }}
            draggable={false}
          />
        ) : (
          <div className={styles.coverLoading} aria-busy="true" />
        )
      ) : (
        <div
          className={styles.coverFill}
          style={{
            background: cover.value,
            backgroundSize: cover.type === "gradient" ? "100% 180%" : undefined,
            backgroundPosition: cover.type === "gradient" ? `50% ${activePosY}%` : undefined,
          }}
        />
      )}

      {repositioning && (
        <div className={styles.repositionHint} data-testid="cover-reposition-hint">
          上下拖动调整位置
        </div>
      )}

      {!readOnly && (
        <div className={styles.coverActionsWrap}>
          {repositioning ? (
            <div className={styles.coverActions} data-visible="true">
              <button
                type="button"
                className={styles.coverActionBtn}
                data-testid="cover-reposition-save"
                onClick={() => {
                  setRepositioning(false);
                  onUpdateCover({ ...cover, positionY: clampCoverPositionY(draftPosY) });
                }}
              >
                保存位置
              </button>
              <button
                type="button"
                className={styles.coverActionBtn}
                data-testid="cover-reposition-cancel"
                onClick={() => {
                  setDraftPosY(cover.positionY);
                  setRepositioning(false);
                }}
              >
                取消
              </button>
            </div>
          ) : (
            <div className={styles.coverActions} data-visible={pickerOpen ? "true" : undefined}>
              <button
                type="button"
                className={styles.coverActionBtn}
                data-testid="cover-change-btn"
                onClick={() => onPickerOpenChange(!pickerOpen)}
              >
                更换封面
              </button>
              <button
                type="button"
                className={styles.coverActionBtn}
                data-testid="cover-reposition-btn"
                onClick={() => {
                  onPickerOpenChange(false);
                  setDraftPosY(cover.positionY);
                  setRepositioning(true);
                }}
              >
                调整位置
              </button>
              <button
                type="button"
                className={styles.coverActionBtn}
                data-testid="cover-remove-btn"
                onClick={() => {
                  onPickerOpenChange(false);
                  onUpdateCover(null);
                }}
              >
                移除
              </button>
            </div>
          )}

          {pickerOpen && (
            <Suspense fallback={null}>
              <CoverPicker
                token={token}
                currentCover={cover}
                align="right"
                onSelect={(next) => onUpdateCover(next)}
                onClose={() => onPickerOpenChange(false)}
              />
            </Suspense>
          )}
        </div>
      )}
    </div>
  );
}

interface IdentityControlsProps {
  token: string;
  icon: string | null;
  cover: PageCover | null;
  readOnly?: boolean;
  onUpdateProps: (patch: Record<string, unknown>) => void;
}

export function PageIdentityControls({
  token,
  icon,
  cover,
  readOnly = false,
  onUpdateProps,
}: IdentityControlsProps) {
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [inlineCoverPickerOpen, setInlineCoverPickerOpen] = useState(false);

  const hasCover = Boolean(cover);
  const hasIcon = Boolean(icon);

  const handleSelectIcon = (nextIcon: string | null) => {
    onUpdateProps({ icon: nextIcon });
  };

  const handleSelectCover = (nextCover: PageCover | null) => {
    onUpdateProps({ cover: serializePageCover(nextCover) });
  };

  if (readOnly && !hasIcon) {
    return null;
  }

  return (
    <div
      className={styles.identityHeader}
      data-testid="page-identity-header"
      data-has-cover={hasCover ? "true" : undefined}
      data-has-icon={hasIcon ? "true" : undefined}
    >
      {hasIcon && (
        <div className={styles.iconAnchor}>
          <button
            type="button"
            className={styles.pageIconBtn}
            data-over-cover={hasCover ? "true" : undefined}
            data-testid="page-icon-btn"
            disabled={readOnly}
            onClick={() => {
              if (readOnly) return;
              setInlineCoverPickerOpen(false);
              setIconPickerOpen((v) => !v);
            }}
            title={readOnly ? undefined : "点击更换图标"}
            aria-label="更换页面图标"
          >
            <span className={styles.pageIconGlyph}>{icon}</span>
          </button>
          {iconPickerOpen && !readOnly && (
            <Suspense fallback={null}>
              <IconPicker
                currentIcon={icon}
                onSelect={handleSelectIcon}
                onClose={() => setIconPickerOpen(false)}
              />
            </Suspense>
          )}
        </div>
      )}

      {!readOnly && (!hasIcon || !hasCover) && (
        <div
          className={styles.hoverBar}
          data-open={iconPickerOpen || inlineCoverPickerOpen ? "true" : undefined}
        >
          {!hasIcon && (
            <div className={styles.triggerAnchor}>
              <button
                type="button"
                className={styles.hoverBtn}
                data-testid="add-icon-btn"
                onClick={() => {
                  setInlineCoverPickerOpen(false);
                  setIconPickerOpen((v) => !v);
                }}
              >
                <span className={styles.hoverBtnIcon} aria-hidden>☺</span>
                <span>添加图标</span>
              </button>
              {iconPickerOpen && (
                <Suspense fallback={null}>
                  <IconPicker
                    currentIcon={null}
                    onSelect={handleSelectIcon}
                    onClose={() => setIconPickerOpen(false)}
                  />
                </Suspense>
              )}
            </div>
          )}

          {!hasCover && (
            <div className={styles.triggerAnchor}>
              <button
                type="button"
                className={styles.hoverBtn}
                data-testid="add-cover-btn"
                onClick={() => {
                  setIconPickerOpen(false);
                  setInlineCoverPickerOpen((v) => !v);
                }}
              >
                <span className={styles.hoverBtnIcon} aria-hidden>▣</span>
                <span>添加封面</span>
              </button>
              {inlineCoverPickerOpen && (
                <Suspense fallback={null}>
                  <CoverPicker
                    token={token}
                    currentCover={null}
                    align="left"
                    onSelect={handleSelectCover}
                    onClose={() => setInlineCoverPickerOpen(false)}
                  />
                </Suspense>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
