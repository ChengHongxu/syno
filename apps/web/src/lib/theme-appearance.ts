/**
 * Theme Packs 预设 + 安全白名单 CSS 令牌覆写（@layer user-theme）。
 * 独立拆分为按需模块，避免将主题包色板拖入首屏同步 JS 预算。
 */

export type ThemePresetId = "paper-ink" | "nordic-slate" | "forest-sage" | "warm-parchment";

export interface AppearanceConfig {
  themePreset: ThemePresetId;
  customTokens: Record<string, string>;
}

export const APPEARANCE_KEY = "syno-appearance";
const STYLE_ELEMENT_ID = "syno-user-theme";

/** 与后端 appearance.ts 完全一致的安全白名单 CSS 令牌 */
export const ALLOWED_APPEARANCE_TOKENS: ReadonlySet<string> = new Set([
  "--paper",
  "--surface",
  "--ink",
  "--accent",
  "--agent",
  "--font-body",
  "--font-mono",
]);

const COLOR_TOKENS = new Set(["--paper", "--surface", "--ink", "--accent", "--agent"]);
const FONT_TOKENS = new Set(["--font-body", "--font-mono"]);

const UNSAFE_CSS_RE =
  /(url\s*\(|expression\s*\(|javascript:|vbscript:|data:|@import|behavior\s*:|-moz-binding|<\/|\/\*|\*\/|[;{}\\\r\n])/i;
const SAFE_COLOR_VALUE_RE =
  /^(#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch)\([0-9a-zA-Z.,%\s/-]+\)|[a-zA-Z]{2,30})$/;
const SAFE_FONT_VALUE_RE = /^[a-zA-Z0-9\u4e00-\u9fff\s,'"-]{1,200}$/;

interface PresetPalette {
  light: Record<string, string>;
  dark: Record<string, string>;
}

const PRESET_PALETTES: Record<ThemePresetId, PresetPalette> = {
  "paper-ink": { light: {}, dark: {} },
  "nordic-slate": {
    light: {
      "--paper": "#f7f9fb",
      "--surface": "#ffffff",
      "--surface-sunk": "#eef2f6",
      "--hairline": "#d8e0e8",
      "--ink-2": "#535f6d",
      "--ink-3": "#606d7b",
      "--accent": "#2563eb",
      "--btn-primary-bg": "#1d4ed8",
      "--btn-primary-bg-hover": "#1e40af",
    },
    dark: {
      "--paper": "#11161d",
      "--surface": "#18202a",
      "--surface-sunk": "#151c25",
      "--hairline": "#283445",
      "--ink-2": "#a8b5c4",
      "--ink-3": "#8b99aa",
      "--accent": "#60a5fa",
    },
  },
  "forest-sage": {
    light: {
      "--paper": "#f6f9f6",
      "--surface": "#fcfdfc",
      "--surface-sunk": "#ecf2ec",
      "--hairline": "#d4e0d5",
      "--ink-2": "#535f56",
      "--ink-3": "#606d63",
      "--accent": "#2d6a4f",
      "--btn-primary-bg": "#245740",
      "--btn-primary-bg-hover": "#1b4332",
      "--agent": "#1b7f6e",
    },
    dark: {
      "--paper": "#121a16",
      "--surface": "#18231e",
      "--surface-sunk": "#151f1a",
      "--hairline": "#293b32",
      "--ink-2": "#a8b8ac",
      "--ink-3": "#899b8f",
      "--accent": "#52b788",
    },
  },
  "warm-parchment": {
    light: {
      "--paper": "#fbf6ec",
      "--surface": "#fdfaf3",
      "--surface-sunk": "#f3ead8",
      "--hairline": "#dfd2bc",
      "--ink": "#2f261c",
      "--ink-2": "#5f5648",
      "--ink-3": "#6d6354",
      "--accent": "#9a5b13",
      "--btn-primary-bg": "#8a4f0f",
      "--btn-primary-bg-hover": "#703f0a",
    },
    dark: {
      "--paper": "#1c1814",
      "--surface": "#241f19",
      "--surface-sunk": "#201b16",
      "--hairline": "#3b3228",
      "--ink": "#f2eadf",
      "--ink-2": "#b8ada0",
      "--ink-3": "#9c8e7e",
      "--accent": "#d99b43",
    },
  },
};

export function getThemePresetTokens(preset: ThemePresetId, mode: "light" | "dark"): Readonly<Record<string, string>> {
  return PRESET_PALETTES[preset][mode];
}

export function isThemePresetId(raw: unknown): raw is ThemePresetId {
  return (
    raw === "paper-ink" ||
    raw === "nordic-slate" ||
    raw === "forest-sage" ||
    raw === "warm-parchment"
  );
}

/** 校验并清洗自定义 CSS 令牌，剔除不在白名单或含注入风险的值 */
export function sanitizeCustomTokens(
  raw: Record<string, string> | null | undefined,
): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, valRaw] of Object.entries(raw)) {
    if (!ALLOWED_APPEARANCE_TOKENS.has(key) || typeof valRaw !== "string") continue;
    const val = valRaw.trim();
    if (!val || val.length > 200 || UNSAFE_CSS_RE.test(val)) continue;
    if (COLOR_TOKENS.has(key) && !SAFE_COLOR_VALUE_RE.test(val)) continue;
    if (FONT_TOKENS.has(key) && !SAFE_FONT_VALUE_RE.test(val)) continue;
    out[key] = val;
  }
  return out;
}

function declBlock(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join("\n");
}

/** 生成注入到 @layer user-theme 的安全 CSS 文本；默认主题且无自定义令牌时返回空串 */
export function buildUserThemeCss(config: AppearanceConfig): string {
  const preset = PRESET_PALETTES[config.themePreset] ?? PRESET_PALETTES["paper-ink"];
  const safeTokens = sanitizeCustomTokens(config.customTokens);

  const lightVars: Record<string, string> = { ...preset.light, ...safeTokens };
  const darkVars: Record<string, string> = { ...preset.dark };
  for (const key of ["--accent", "--agent", "--font-body", "--font-mono"] as const) {
    if (safeTokens[key]) darkVars[key] = safeTokens[key];
  }
  if (safeTokens["--font-body"]) {
    lightVars["--font-prose"] = safeTokens["--font-body"];
    darkVars["--font-prose"] = safeTokens["--font-body"];
  }

  const parts: string[] = [];
  if (Object.keys(lightVars).length > 0) {
    parts.push(`:root {\n${declBlock(lightVars)}\n}`);
  }
  if (Object.keys(darkVars).length > 0) {
    const body = declBlock(darkVars);
    parts.push(`:root[data-theme="dark"] {\n${body}\n}`);
    parts.push(`@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {\n${body}\n  }\n}`);
  }
  const accent = safeTokens["--accent"];
  if (accent) {
    // XYZ 的 Y 是相对亮度。等比例压低至 0.18，保留色相并为白字留出 4.5:1 的余量。
    const opaqueAccent = `rgb(from ${accent} clamp(0, r, 255) clamp(0, g, 255) clamp(0, b, 255) / 1)`;
    const scale = "0.18 / max(y, 0.18)";
    const primaryBg = `color(from ${opaqueAccent} xyz-d65 calc(x * ${scale}) min(y, 0.18) calc(z * ${scale}))`;
    const primaryHover = "color-mix(in srgb-linear, var(--btn-primary-bg) 75%, black)";
    // 两种模式共享按钮规则。浏览器不支持该颜色表达式时继续使用主题包底色。
    parts.push(`@supports (color: ${primaryBg}) {
  :root {
    --btn-primary-bg: ${primaryBg};
    --btn-primary-bg-hover: ${primaryHover};
  }
}`);
  }
  if (parts.length === 0) return "";
  return `@layer user-theme {\n${parts.join("\n")}\n}`;
}

export function readSavedAppearance(): AppearanceConfig {
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return { themePreset: "paper-ink", customTokens: {} };
    const parsed = JSON.parse(raw) as { themePreset?: unknown; customTokens?: Record<string, string> };
    return {
      themePreset: isThemePresetId(parsed.themePreset) ? parsed.themePreset : "paper-ink",
      customTokens: sanitizeCustomTokens(parsed.customTokens),
    };
  } catch {
    return { themePreset: "paper-ink", customTokens: {} };
  }
}

export function applyAppearance(config: AppearanceConfig, persistLocal = true): void {
  const normalized: AppearanceConfig = {
    themePreset: isThemePresetId(config.themePreset) ? config.themePreset : "paper-ink",
    customTokens: sanitizeCustomTokens(config.customTokens),
  };

  if (typeof document !== "undefined") {
    const css = buildUserThemeCss(normalized);
    let el = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
    if (!css) {
      el?.remove();
    } else {
      if (!el) {
        el = document.createElement("style");
        el.id = STYLE_ELEMENT_ID;
        document.head.appendChild(el);
      }
      el.textContent = css;
    }
  }

  if (persistLocal) {
    try {
      localStorage.setItem(APPEARANCE_KEY, JSON.stringify(normalized));
    } catch {
      // 隐私模式忽略本地缓存失败
    }
  }
}
