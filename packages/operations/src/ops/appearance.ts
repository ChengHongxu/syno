/**
 * Phase 3 Layer 2 视觉与交互微扩展（user_appearance_prefs）：
 * 主题包预设、作用域安全 CSS 令牌覆写白名单与自定义快捷键偏好。
 */
import { z } from "zod";
import { AppError } from "@syno/shared";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

export const ALLOWED_APPEARANCE_TOKENS = new Set([
  "--paper",
  "--surface",
  "--ink",
  "--accent",
  "--agent",
  "--font-body",
  "--font-mono",
]);

const COLOR_TOKENS = new Set([
  "--paper",
  "--surface",
  "--ink",
  "--accent",
  "--agent",
]);

const FONT_TOKENS = new Set(["--font-body", "--font-mono"]);

const UNSAFE_CSS_RE =
  /(url\s*\(|expression\s*\(|javascript:|vbscript:|data:|@import|behavior\s*:|-moz-binding|<\/|\/\*|\*\/|[;{}\\\r\n])/i;

const SAFE_COLOR_VALUE_RE =
  /^(#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch)\([0-9a-zA-Z.,%\s/-]+\)|[a-zA-Z]{2,30})$/;

const SAFE_FONT_VALUE_RE = /^[a-zA-Z0-9\u4e00-\u9fff\s,'"-]{1,200}$/;

const SAFE_THEME_PRESET_RE = /^[a-z0-9][a-z0-9_-]{0,59}$/;
const SAFE_KEYBIND_ACTION_RE = /^[a-zA-Z0-9._:-]{1,80}$/;
const SAFE_KEYBIND_SHORTCUT_RE = /^[a-zA-Z0-9+\-_.,/ ]{0,40}$/;

export function validateAppearanceTokens(
  tokens: Record<string, string>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(tokens)) {
    if (!ALLOWED_APPEARANCE_TOKENS.has(key)) {
      throw new AppError(
        "bad_request",
        `不允许覆写非白名单 CSS 令牌: ${key}（允许：${[...ALLOWED_APPEARANCE_TOKENS].join(", ")}）`,
      );
    }
    const val = rawVal.trim();
    if (!val) continue;
    if (val.length > 200 || UNSAFE_CSS_RE.test(val)) {
      throw new AppError("bad_request", `CSS 令牌 ${key} 包含不安全字符或被禁止的表达式`);
    }
    if (COLOR_TOKENS.has(key) && !SAFE_COLOR_VALUE_RE.test(val)) {
      throw new AppError("bad_request", `颜色令牌 ${key} 格式无效: ${val}`);
    }
    if (FONT_TOKENS.has(key) && !SAFE_FONT_VALUE_RE.test(val)) {
      throw new AppError("bad_request", `字体令牌 ${key} 格式无效: ${val}`);
    }
    sanitized[key] = val;
  }
  return sanitized;
}

export function validateAppearanceKeybindings(
  bindings: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(bindings);
  if (entries.length > 100) {
    throw new AppError("bad_request", "自定义快捷键数量不能超过 100 条");
  }
  const sanitized: Record<string, string> = {};
  for (const [action, rawShortcut] of entries) {
    if (!SAFE_KEYBIND_ACTION_RE.test(action)) {
      throw new AppError("bad_request", `无效的快捷键动作名: ${action}`);
    }
    const shortcut = rawShortcut.trim();
    if (!SAFE_KEYBIND_SHORTCUT_RE.test(shortcut)) {
      throw new AppError("bad_request", `无效的快捷键组合: ${shortcut}`);
    }
    sanitized[action] = shortcut;
  }
  return sanitized;
}

interface AppearanceRow {
  principal_id: string;
  workspace_id: string;
  theme_preset: string;
  custom_tokens: Record<string, string> | null;
  custom_keybindings: Record<string, string> | null;
  updated_at: Date;
}

const AppearancePrefsSchema = z.object({
  themePreset: z.string(),
  customTokens: z.record(z.string(), z.string()),
  customKeybindings: z.record(z.string(), z.string()),
});

export const appearanceGet = defineOp({
  name: "appearance.get",
  title: "获取个人外观与快捷键偏好",
  description: "读取当前用户的主题包预设、作用域 CSS 令牌覆写与自定义快捷键映射。",
  input: z.object({}),
  output: AppearancePrefsSchema,
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: false,
  async execute(_input, ctx, c) {
    const res = await c.query<AppearanceRow>(
      `select principal_id, workspace_id, theme_preset, custom_tokens, custom_keybindings, updated_at
         from user_appearance_prefs
        where principal_id = $1 and workspace_id = $2`,
      [ctx.principal.id, ctx.principal.workspace_id],
    );
    const row = res.rows[0];
    if (!row) {
      return {
        themePreset: "paper-ink",
        customTokens: {},
        customKeybindings: {},
      };
    }
    return {
      themePreset: row.theme_preset || "paper-ink",
      customTokens:
        row.custom_tokens && typeof row.custom_tokens === "object" ? row.custom_tokens : {},
      customKeybindings:
        row.custom_keybindings && typeof row.custom_keybindings === "object"
          ? row.custom_keybindings
          : {},
    };
  },
});

export const appearanceUpdate = defineOp({
  name: "appearance.update",
  title: "更新个人外观与快捷键偏好",
  description:
    "保存当前用户的主题包预设、安全白名单 CSS 令牌覆写（--paper/--surface/--ink/--accent/--agent/--font-body/--font-mono）及自定义快捷键。",
  input: z.object({
    themePreset: z.string().trim().min(1).max(60).optional(),
    customTokens: z.record(z.string(), z.string()).optional(),
    customKeybindings: z.record(z.string(), z.string()).optional(),
  }),
  output: AppearancePrefsSchema,
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<AppearanceRow>(
      `select principal_id, workspace_id, theme_preset, custom_tokens, custom_keybindings, updated_at
         from user_appearance_prefs
        where principal_id = $1 and workspace_id = $2`,
      [ctx.principal.id, wsId],
    );
    const cur = curRes.rows[0];

    let nextTheme = cur?.theme_preset ?? "paper-ink";
    if (input.themePreset !== undefined) {
      if (!SAFE_THEME_PRESET_RE.test(input.themePreset)) {
        throw new AppError("bad_request", `无效的主题预设名: ${input.themePreset}`);
      }
      nextTheme = input.themePreset;
    }

    const nextTokens =
      input.customTokens !== undefined
        ? validateAppearanceTokens(input.customTokens)
        : (cur?.custom_tokens ?? {});

    const nextKeybindings =
      input.customKeybindings !== undefined
        ? validateAppearanceKeybindings(input.customKeybindings)
        : (cur?.custom_keybindings ?? {});

    await c.query(
      `insert into user_appearance_prefs
        (principal_id, workspace_id, theme_preset, custom_tokens, custom_keybindings, updated_at)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, now())
       on conflict (principal_id) do update
         set theme_preset = excluded.theme_preset,
             custom_tokens = excluded.custom_tokens,
             custom_keybindings = excluded.custom_keybindings,
             updated_at = now()`,
      [
        ctx.principal.id,
        wsId,
        nextTheme,
        JSON.stringify(nextTokens),
        JSON.stringify(nextKeybindings),
      ],
    );

    await recordChange(c, ctx, {
      op: "appearance.update",
      riskClass: 1,
      nodeId: null,
      payload: {
        themePreset: nextTheme,
        tokenKeys: Object.keys(nextTokens),
        keybindingCount: Object.keys(nextKeybindings).length,
      },
      inverse: cur
        ? {
            themePreset: cur.theme_preset,
            customTokens: cur.custom_tokens ?? {},
            customKeybindings: cur.custom_keybindings ?? {},
          }
        : null,
    });

    return {
      themePreset: nextTheme,
      customTokens: nextTokens,
      customKeybindings: nextKeybindings,
    };
  },
});
