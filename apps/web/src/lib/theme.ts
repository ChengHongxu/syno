/**
 * 主题偏好：跟随系统 / 强制亮 / 强制暗。
 * Theme Packs 与 CSS 令牌覆写拆至 ./theme-appearance.ts 以保护首屏预算，并在此统一再导出。
 */
export {
  ALLOWED_APPEARANCE_TOKENS,
  APPEARANCE_KEY,
  applyAppearance,
  buildUserThemeCss,
  isThemePresetId,
  readSavedAppearance,
  sanitizeCustomTokens,
  type AppearanceConfig,
  type ThemePresetId,
} from "./theme-appearance.ts";

export type ThemePref = "system" | "light" | "dark";

export const THEME_KEY = "syno-theme";

/** 三个状态的展示文案，按钮 title 与无障碍标签共用 */
export const THEME_LABEL: Record<ThemePref, string> = {
  system: "主题：跟随系统",
  light: "主题：亮色",
  dark: "主题：暗色",
};

export function readThemePref(): ThemePref {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // 隐私模式 / 站点数据被禁：读不到就当跟随系统
  }
  return "system";
}

export function resolveEffectiveTheme(pref: ThemePref): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function syncThemeColorMeta(pref: ThemePref): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;
  meta.content = resolveEffectiveTheme(pref) === "dark" ? "#191919" : "#ffffff";
}

/** 把偏好写进 `<html data-theme>`，同步移动浏览器状态栏色，并记下来供下次启动用 */
export function applyThemePref(pref: ThemePref): void {
  const root = document.documentElement;
  if (pref === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", pref);
  syncThemeColorMeta(pref);
  try {
    localStorage.setItem(THEME_KEY, pref);
  } catch {
    // 记不住就只在本次会话生效，不影响当前显示
  }
}

/** 监听操作系统浅/深色变化，在跟随系统模式下实时同步状态栏颜色 */
export function subscribeSystemTheme(getPref: () => ThemePref): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onChange = () => syncThemeColorMeta(getPref());
  syncThemeColorMeta(getPref());
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/** 点一次换下一个：系统 → 亮 → 暗 → 系统 */
export function nextThemePref(pref: ThemePref): ThemePref {
  if (pref === "system") return "light";
  if (pref === "light") return "dark";
  return "system";
}
