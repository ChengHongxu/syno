import { useEffect, useRef, useState } from "react";
import { uploadImageFile } from "../blocks/imageUpload.ts";
import { isSafeCoverImageUrl, type PageCover } from "../../lib/page-identity.ts";
import styles from "./CoverPicker.module.css";

interface CoverPreset {
  id: string;
  label: string;
  type: "gradient" | "color";
  value: string;
}

const GRADIENT_PRESETS: readonly CoverPreset[] = [
  {
    id: "grad-mist",
    label: "晨雾蓝",
    type: "gradient",
    value: "linear-gradient(120deg, #e0ecff 0%, #c7d9f8 50%, #e9e4f5 100%)",
  },
  {
    id: "grad-peach",
    label: "暖杏霞",
    type: "gradient",
    value: "linear-gradient(120deg, #fbe8dc 0%, #f5d0c5 50%, #f2e2d2 100%)",
  },
  {
    id: "grad-sage",
    label: "青苔绿",
    type: "gradient",
    value: "linear-gradient(120deg, #ddeee4 0%, #c3e0d1 50%, #dfeae6 100%)",
  },
  {
    id: "grad-amber",
    label: "暖阳金",
    type: "gradient",
    value: "linear-gradient(120deg, #fbf0d1 0%, #f4d6a0 50%, #f7e4c6 100%)",
  },
  {
    id: "grad-lavender",
    label: "丁香紫",
    type: "gradient",
    value: "linear-gradient(120deg, #ebe3f9 0%, #d4c6f2 50%, #e8ddf5 100%)",
  },
  {
    id: "grad-dusk",
    label: "暮色蓝紫",
    type: "gradient",
    value: "linear-gradient(135deg, #2d3a5c 0%, #4b5079 52%, #72688f 100%)",
  },
  {
    id: "grad-obsidian",
    label: "墨石夜",
    type: "gradient",
    value: "linear-gradient(135deg, #23252a 0%, #373b44 55%, #4d5360 100%)",
  },
  {
    id: "grad-ocean",
    label: "深海青蓝",
    type: "gradient",
    value: "linear-gradient(135deg, #1d4e68 0%, #2e718d 52%, #5998ad 100%)",
  },
  {
    id: "grad-terracotta",
    label: "赤陶暖棕",
    type: "gradient",
    value: "linear-gradient(135deg, #7c4a3a 0%, #a5644e 52%, #cb8f73 100%)",
  },
  {
    id: "grad-forest",
    label: "松林深绿",
    type: "gradient",
    value: "linear-gradient(135deg, #24453a 0%, #386655 52%, #5e8f7b 100%)",
  },
];

const COLOR_PRESETS: readonly CoverPreset[] = [
  { id: "color-stone", label: "暖灰", type: "color", value: "#e9e6e1" },
  { id: "color-sand", label: "米沙", type: "color", value: "#efe5d5" },
  { id: "color-rose", label: "柔粉", type: "color", value: "#f3dfe5" },
  { id: "color-sky", label: "晴空", type: "color", value: "#dcebf7" },
  { id: "color-mint", label: "薄荷", type: "color", value: "#dceee4" },
  { id: "color-slate", label: "石板蓝", type: "color", value: "#344254" },
  { id: "color-charcoal", label: "炭墨", type: "color", value: "#2c2c2b" },
  { id: "color-plum", label: "梅子紫", type: "color", value: "#4a3854" },
];

type TabKey = "gallery" | "upload" | "link";

interface Props {
  token: string;
  currentCover: PageCover | null;
  align?: "left" | "right";
  onSelect: (cover: PageCover | null) => void;
  onClose: () => void;
}

export default function CoverPicker({
  token,
  currentCover,
  align = "right",
  onSelect,
  onClose,
}: Props) {
  const [tab, setTab] = useState<TabKey>("gallery");
  const [urlInput, setUrlInput] = useState(
    currentCover?.type === "url" ? currentCover.value : "",
  );
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const handleUploadFile = async (file: File) => {
    setError(null);
    setUploading(true);
    try {
      const uploaded = await uploadImageFile(file, token);
      onSelect({ type: "url", value: uploaded.url, positionY: 50 });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "上传封面图片失败");
    } finally {
      setUploading(false);
    }
  };

  const handleApplyUrl = () => {
    const trimmed = urlInput.trim();
    if (!isSafeCoverImageUrl(trimmed)) {
      setError("请输入有效的 http(s):// 图片链接或站内文件地址");
      return;
    }
    setError(null);
    onSelect({ type: "url", value: trimmed, positionY: 50 });
    onClose();
  };

  return (
    <div
      ref={popRef}
      className={styles.popover}
      data-align={align}
      role="dialog"
      aria-label="选择页面封面"
      data-testid="cover-picker"
      onClick={(e) => e.stopPropagation()}
    >
      <div className={styles.tabs}>
        <div className={styles.tabGroup} role="tablist">
          {(
            [
              ["gallery", "图库"],
              ["upload", "上传图片"],
              ["link", "图片链接"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={styles.tabBtn}
              data-active={tab === key ? "true" : undefined}
              data-testid={`cover-tab-${key}`}
              onClick={() => {
                setTab(key);
                setError(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {currentCover && (
          <button
            type="button"
            className={styles.removeBtn}
            data-testid="cover-picker-remove"
            onClick={() => {
              onSelect(null);
              onClose();
            }}
          >
            移除
          </button>
        )}
      </div>

      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}

      {tab === "gallery" && (
        <div className={styles.galleryBody}>
          <div className={styles.sectionLabel}>渐变</div>
          <div className={styles.swatchGrid}>
            {GRADIENT_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={styles.swatch}
                style={{ background: preset.value }}
                title={preset.label}
                aria-label={`选择渐变封面：${preset.label}`}
                data-preset-id={preset.id}
                data-selected={currentCover?.value === preset.value ? "true" : undefined}
                onClick={() => {
                  onSelect({ type: preset.type, value: preset.value, positionY: 50 });
                  onClose();
                }}
              />
            ))}
          </div>

          <div className={styles.sectionLabel}>纯色</div>
          <div className={styles.swatchGrid}>
            {COLOR_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={styles.swatch}
                style={{ background: preset.value }}
                title={preset.label}
                aria-label={`选择纯色封面：${preset.label}`}
                data-preset-id={preset.id}
                data-selected={currentCover?.value === preset.value ? "true" : undefined}
                onClick={() => {
                  onSelect({ type: preset.type, value: preset.value, positionY: 50 });
                  onClose();
                }}
              />
            ))}
          </div>
        </div>
      )}

      {tab === "upload" && (
        <div className={styles.uploadBody}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            hidden
            data-testid="cover-upload-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void handleUploadFile(file);
            }}
          />
          <button
            type="button"
            className={styles.uploadBtn}
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            data-testid="cover-upload-trigger"
          >
            {uploading ? "上传中…" : "选择本地图片上传"}
          </button>
          <p className={styles.uploadHint}>
            支持 PNG / JPG / WebP / GIF，单张上限 4MB，推荐宽屏横图（1500×400）。
          </p>
        </div>
      )}

      {tab === "link" && (
        <div className={styles.linkBody}>
          <input
            type="url"
            className={styles.urlInput}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleApplyUrl();
              }
            }}
            placeholder="粘贴图片链接（https://…）"
            aria-label="封面图片链接"
            data-testid="cover-url-input"
            autoFocus
          />
          <button
            type="button"
            className={styles.submitBtn}
            onClick={handleApplyUrl}
            disabled={!urlInput.trim()}
            data-testid="cover-url-submit"
          >
            应用封面
          </button>
        </div>
      )}
    </div>
  );
}
