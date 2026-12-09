import { useEffect } from "react";
import type { FilterMode as SearchFilterMode } from "../../editor/search/SearchPalette.tsx";

export interface UseShellShortcutsArgs {
  overlayOpen: boolean;
  closeOverlays: () => void;
  toggleRail: () => void;
  togglePanel: () => void;
  toggleSearchPalette: (mode: SearchFilterMode) => void;
  onQuickCapture: () => void;
}

/**
 * 全局键盘快捷键：
 * - ⌥N：快速捕获（使用 code 判断，避免 macOS 上 ⌥N 产生死键字符）
 * - Esc：关闭窄屏抽屉遮罩
 * - ⌘\：折叠/展开侧栏
 * - ⌘K：全文/命令检索
 * - ⌘P：按标题快速跳转
 * - ⌘⇧I：开关审计/动态面板
 */
export function useShellShortcuts({
  overlayOpen,
  closeOverlays,
  toggleRail,
  togglePanel,
  toggleSearchPalette,
  onQuickCapture,
}: UseShellShortcutsArgs): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyN") {
        e.preventDefault();
        onQuickCapture();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onQuickCapture]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && overlayOpen) {
        closeOverlays();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        toggleRail();
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        toggleSearchPalette("all");
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        toggleSearchPalette("title");
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        togglePanel();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [overlayOpen, closeOverlays, toggleRail, togglePanel, toggleSearchPalette]);
}
