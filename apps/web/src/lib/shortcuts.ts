/**
 * 跨平台快捷键文案格式化工具：
 * macOS 显示 ⌘ / ⌥ / ⇧，Linux / Windows 显示 Ctrl / Alt / Shift。
 */

interface NavigatorWithUAData extends Navigator {
  userAgentData?: { platform?: string };
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as NavigatorWithUAData;
  const platform = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * 将规范化快捷键描述符转换为当前操作系统惯用展示。
 * 示例：
 * - "Mod+K"       -> Mac: "⌘K"       / Win·Linux: "Ctrl+K"
 * - "Alt+N"       -> Mac: "⌥N"       / Win·Linux: "Alt+N"
 * - "Mod+Shift+\\" -> Mac: "⌘⇧\\"    / Win·Linux: "Ctrl+Shift+\\"
 * - "Mod+Enter"   -> Mac: "⌘↵"       / Win·Linux: "Ctrl+Enter"
 */
export function formatShortcut(spec: string, mac = isMacPlatform()): string {
  const parts = spec
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return spec;

  const mapped = parts.map((token) => {
    const lower = token.toLowerCase();
    if (lower === 'mod' || lower === 'cmd' || lower === 'meta') {
      return mac ? '⌘' : 'Ctrl';
    }
    if (lower === 'ctrl' || lower === 'control') {
      return mac ? '⌃' : 'Ctrl';
    }
    if (lower === 'alt' || lower === 'opt' || lower === 'option') {
      return mac ? '⌥' : 'Alt';
    }
    if (lower === 'shift') {
      return mac ? '⇧' : 'Shift';
    }
    if (lower === 'enter' || lower === 'return') {
      return mac ? '↵' : 'Enter';
    }
    if (lower === 'backspace') {
      return mac ? '⌫' : 'Backspace';
    }
    if (lower === 'esc' || lower === 'escape') {
      return 'Esc';
    }
    if (lower === 'backslash') {
      return '\\';
    }
    return token.length === 1 ? token.toUpperCase() : token;
  });

  return mac ? mapped.join('') : mapped.join('+');
}
