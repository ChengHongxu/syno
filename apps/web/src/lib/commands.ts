/**
 * 中央命令与可重映射快捷键注册表（Command Registry）。
 *
 * 与 `appearance.get` / `appearance.update` 持久化对接，并维护 localStorage 即时缓存与订阅通知，
 * 供 `useShellShortcuts.ts` 与 `PreferencesPanel.tsx` 实时同步。
 */
import { isMacPlatform } from "./shortcuts.ts";

export type CommandId =
  | "search.open"
  | "search.title"
  | "capture.open"
  | "rail.toggle"
  | "panel.audit"
  | "inbox.open"
  | "graph.open"
  | "journal.today"
  | "home.open"
  | "agents.open"
  | "calendar.open"
  | "tasks.open";

export interface CommandDefinition {
  id: CommandId;
  label: string;
  description: string;
  defaultShortcut: string;
}

export const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
  { id: "journal.today", label: "打开今日日记", description: "打开或新建今天的日记", defaultShortcut: "Alt+J" },
  { id: "home.open", label: "打开首页", description: "返回工作区首页", defaultShortcut: "Alt+H" },
  { id: "agents.open", label: "打开 Agents", description: "查看工作区中的 Agents", defaultShortcut: "Alt+A" },
  { id: "calendar.open", label: "打开日历", description: "浏览日记与任务到期日", defaultShortcut: "Alt+C" },
  { id: "tasks.open", label: "打开任务", description: "查看个人任务数据库", defaultShortcut: "Alt+T" },
  {
    id: "search.open",
    label: "快速搜索与命令面板",
    description: "打开全局检索与快捷命令面板",
    defaultShortcut: "Mod+K",
  },
  {
    id: "search.title",
    label: "按标题快速跳转",
    description: "仅按页面标题筛选并快速切换文档",
    defaultShortcut: "Mod+P",
  },
  {
    id: "capture.open",
    label: "快速捕获",
    description: "随时记录灵感片段并写入速记本",
    defaultShortcut: "Alt+N",
  },
  {
    id: "rail.toggle",
    label: "折叠或展开左侧边栏",
    description: "切换左侧目录导航栏收起状态",
    defaultShortcut: "Mod+Backslash",
  },
  {
    id: "panel.audit",
    label: "开关审计与动态面板",
    description: "打开或关闭右侧文档变更审计面板",
    defaultShortcut: "Alt+Shift+K",
  },
  {
    id: "inbox.open",
    label: "打开收件箱",
    description: "查看待批提案、提及、过期知识与异常执行",
    defaultShortcut: "Alt+Shift+J",
  },
  {
    id: "graph.open",
    label: "打开知识图谱",
    description: "可视化浏览空间页面间的双向链接关系",
    defaultShortcut: "Mod+Shift+G",
  },
];

export const KEYBINDINGS_KEY = "syno-keybindings";
const SAFE_SHORTCUT_RE = /^[a-zA-Z0-9+\-_.,/ ]{1,40}$/;

const listeners = new Set<() => void>();

export interface ParsedShortcut {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

function canonicalKeyName(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
  if (t === "\\" || t.toLowerCase() === "backslash") return "Backslash";
  if (t.length === 1) return t.toUpperCase();
  const lower = t.toLowerCase();
  if (lower === "enter" || lower === "return") return "Enter";
  if (lower === "esc" || lower === "escape") return "Escape";
  if (lower === "space" || lower === " ") return "Space";
  return t[0]!.toUpperCase() + t.slice(1);
}

/** 规范化快捷键描述符（与后端 appearance.update 的正则白名单兼容） */
export function normalizeKeybinding(spec: string): string | null {
  const parts = spec
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = "";

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "mod" || lower === "cmd" || lower === "meta") {
      mod = true;
    } else if (lower === "ctrl" || lower === "control") {
      ctrl = true;
    } else if (lower === "alt" || lower === "opt" || lower === "option") {
      alt = true;
    } else if (lower === "shift") {
      shift = true;
    } else {
      key = canonicalKeyName(part);
    }
  }

  if (!key) return null;
  if (!mod && !ctrl && !alt) return null;

  const tokens: string[] = [];
  if (mod) tokens.push("Mod");
  if (ctrl && !mod) tokens.push("Ctrl");
  if (alt) tokens.push("Alt");
  if (shift) tokens.push("Shift");
  tokens.push(key);
  const out = tokens.join("+");
  return SAFE_SHORTCUT_RE.test(out) ? out : null;
}

export function parseKeybinding(spec: string): ParsedShortcut | null {
  const normalized = normalizeKeybinding(spec);
  if (!normalized) return null;
  const parts = normalized.split("+");
  const key = parts[parts.length - 1] ?? "";
  const mods = new Set(parts.slice(0, -1));
  return {
    mod: mods.has("Mod"),
    ctrl: mods.has("Ctrl"),
    alt: mods.has("Alt"),
    shift: mods.has("Shift"),
    key,
  };
}

/** 判断 KeyboardEvent 是否匹配快捷键规范（兼容 macOS ⌥ 死键与 Backslash） */
export function matchesKeybinding(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key" | "code">,
  spec: string,
  mac = isMacPlatform(),
): boolean {
  const parsed = parseKeybinding(spec);
  if (!parsed) return false;

  const expectedMeta = parsed.mod ? mac : false;
  const expectedCtrl = parsed.mod ? !mac : parsed.ctrl;

  if (parsed.mod) {
    // 兼容跨平台习惯：Mod 接受 metaKey 或 ctrlKey（单修饰键），严格区分 alt/shift
    if (!(e.metaKey || e.ctrlKey)) return false;
  } else {
    if (e.metaKey !== expectedMeta || e.ctrlKey !== expectedCtrl) return false;
  }
  if (e.altKey !== parsed.alt || e.shiftKey !== parsed.shift) return false;

  if (parsed.key === "Backslash") {
    return e.key === "\\" || e.code === "Backslash";
  }
  if (parsed.key.length === 1 && /^[A-Z]$/.test(parsed.key)) {
    return e.key.toUpperCase() === parsed.key || e.code === `Key${parsed.key}`;
  }
  if (parsed.key.length === 1 && /^[0-9]$/.test(parsed.key)) {
    return e.key === parsed.key || e.code === `Digit${parsed.key}`;
  }
  return e.key.toLowerCase() === parsed.key.toLowerCase();
}

/** 将键盘事件转换为可持久化的规范快捷键字符串；纯修饰键或无修饰键返回 null */
export function eventToKeybinding(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key" | "code">,
): string | null {
  const rawKey = e.key;
  if (
    rawKey === "Meta" ||
    rawKey === "Control" ||
    rawKey === "Alt" ||
    rawKey === "Shift" ||
    rawKey === "Dead"
  ) {
    return null;
  }
  let keyToken = "";
  if (e.code === "Backslash" || rawKey === "\\") {
    keyToken = "Backslash";
  } else if (/^Key([A-Z])$/.test(e.code)) {
    keyToken = e.code.slice(3);
  } else if (/^Digit([0-9])$/.test(e.code)) {
    keyToken = e.code.slice(5);
  } else if (rawKey.length === 1 && /^[a-zA-Z0-9.,/-]$/.test(rawKey)) {
    keyToken = rawKey.toUpperCase();
  } else if (/^F([1-9]|1[0-2])$/.test(rawKey)) {
    keyToken = rawKey;
  } else {
    return null;
  }

  const parts: string[] = [];
  if (e.metaKey || e.ctrlKey) parts.push("Mod");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;
  parts.push(keyToken);
  return normalizeKeybinding(parts.join("+"));
}

export function sanitizeKeybindingOverrides(
  raw: Record<string, string> | null | undefined,
): Partial<Record<CommandId, string>> {
  if (!raw || typeof raw !== "object") return {};
  const validIds = new Set<string>(COMMAND_DEFINITIONS.map((c) => c.id));
  const out: Partial<Record<CommandId, string>> = {};
  for (const [id, spec] of Object.entries(raw)) {
    if (!validIds.has(id) || typeof spec !== "string") continue;
    const normalized = normalizeKeybinding(spec);
    if (normalized) out[id as CommandId] = normalized;
  }
  return out;
}

export function readKeybindingOverrides(): Partial<Record<CommandId, string>> {
  try {
    const raw = localStorage.getItem(KEYBINDINGS_KEY);
    if (!raw) return {};
    return sanitizeKeybindingOverrides(JSON.parse(raw) as Record<string, string>);
  } catch {
    return {};
  }
}

export function resolveEffectiveKeybindings(
  overrides: Partial<Record<CommandId, string>> = readKeybindingOverrides(),
): Record<CommandId, string> {
  const result = {} as Record<CommandId, string>;
  for (const def of COMMAND_DEFINITIONS) {
    result[def.id] = overrides[def.id] ?? def.defaultShortcut;
  }
  return result;
}

export function saveKeybindingOverrides(
  overrides: Partial<Record<CommandId, string>>,
): Partial<Record<CommandId, string>> {
  const cleaned = sanitizeKeybindingOverrides(overrides as Record<string, string>);
  try {
    localStorage.setItem(KEYBINDINGS_KEY, JSON.stringify(cleaned));
  } catch {
    // 忽略隐私模式缓存失败
  }
  for (const fn of listeners) fn();
  return cleaned;
}

export function subscribeKeybindings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
