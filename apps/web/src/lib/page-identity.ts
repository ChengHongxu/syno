/**
 * 页面身份（Emoji 图标、封面图、收藏标记）的统一解析与序列化工具。
 *
 * 与 apps/server/src/share.ts 保持 100% 兼容：
 * - props.icon: string | null（Emoji 字符）
 * - props.cover: { type: "gradient" | "color" | "url", value: string, positionY?: number, position?: number } | null
 * - props.favorite: boolean | null
 */

export type PageCoverType = "gradient" | "color" | "url";

export interface PageCover {
  type: PageCoverType;
  value: string;
  /** 垂直对齐百分比（0–100，默认 50），用于 object-position: 50% ${positionY}% */
  positionY: number;
}

const SAFE_CSS_BG_RE = /^[#a-zA-Z0-9(),.%\s+-]+$/;

export function isSafeCssBackground(raw: string): boolean {
  const v = raw.trim();
  if (!v || v.length > 300) return false;
  if (/url\s*\(|expression|import|javascript:/i.test(v)) return false;
  return SAFE_CSS_BG_RE.test(v);
}

export function isSafeCoverImageUrl(raw: string): boolean {
  const v = raw.trim();
  if (!v) return false;
  if (v.startsWith("/api/files/")) return true;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function clampCoverPositionY(val: unknown): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function readPageIcon(props?: Record<string, unknown> | null): string | null {
  const raw = props?.icon;
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const v =
      typeof obj.value === "string"
        ? obj.value.trim()
        : typeof obj.emoji === "string"
          ? obj.emoji.trim()
          : "";
    return v || null;
  }
  return null;
}

export function readPageCover(props?: Record<string, unknown> | null): PageCover | null {
  const raw = props?.cover;
  if (!raw) return null;

  let kind = "";
  let value = "";
  let positionY = 50;

  if (typeof raw === "string") {
    value = raw.trim();
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    kind = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    value =
      typeof obj.value === "string"
        ? obj.value.trim()
        : typeof obj.url === "string"
          ? obj.url.trim()
          : "";
    const rawPos =
      typeof obj.positionY === "number"
        ? obj.positionY
        : typeof obj.position === "number"
          ? obj.position
          : typeof obj.y === "number"
            ? obj.y
            : typeof obj.offsetY === "number"
              ? obj.offsetY
              : 50;
    positionY = clampCoverPositionY(rawPos);
  }

  if (!value) return null;

  const isUrl =
    kind === "url" ||
    kind === "image" ||
    kind === "upload" ||
    value.startsWith("/api/files/") ||
    /^https?:\/\//i.test(value);

  if (isUrl) {
    if (!isSafeCoverImageUrl(value)) return null;
    return { type: "url", value, positionY };
  }

  if (!isSafeCssBackground(value)) return null;
  const coverType: PageCoverType =
    kind === "color" || (!kind && !value.includes("gradient(")) ? "color" : "gradient";
  return { type: coverType, value, positionY };
}

/** 序列化封面对象（同时写入 positionY 与 share.ts 读取的 position 字段） */
export function serializePageCover(
  cover: { type: PageCoverType; value: string; positionY?: number } | null,
): Record<string, unknown> | null {
  if (!cover) return null;
  const pos = clampCoverPositionY(cover.positionY ?? 50);
  return {
    type: cover.type,
    value: cover.value,
    positionY: pos,
    position: pos,
  };
}

export function readPageFavorite(props?: Record<string, unknown> | null): boolean {
  return props?.favorite === true;
}

export function formatRelativeTimeZh(iso?: string | null, suffix = ""): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const now = Date.now();
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return `刚刚${suffix}`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前${suffix}`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前${suffix}`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前${suffix}`;
  const d = new Date(ts);
  if (d.getFullYear() === new Date(now).getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日${suffix}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日${suffix}`;
}
