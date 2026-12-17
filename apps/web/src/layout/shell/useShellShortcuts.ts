import { useEffect, useState } from "react";
import type { FilterMode as SearchFilterMode } from "../../editor/search/SearchPalette.tsx";
import {
  matchesKeybinding,
  resolveEffectiveKeybindings,
  subscribeKeybindings,
} from "../../lib/commands.ts";

export interface UseShellShortcutsArgs {
  overlayOpen: boolean;
  closeOverlays: () => void;
  toggleRail: () => void;
  togglePanel: () => void;
  toggleSearchPalette: (mode: SearchFilterMode) => void;
  onQuickCapture: () => void;
  onOpenInbox: () => void;
  onOpenGraph?: () => void;
  onTodayJournal: () => void;
  onOpenCalendar: () => void;
  onOpenTasks: () => void;
}

/**
 * 全局键盘快捷键（接入中央 Command Registry，支持用户自定义重映射）：
 * - 默认 ⌥N：快速捕获
 * - 默认 ⌘\：折叠/展开侧栏
 * - 默认 ⌘K：全文/命令检索
 * - 默认 ⌘P：按标题快速跳转
 * - 默认 ⌘⇧U：开关审计/动态面板
 * - 默认 ⌘⇧E：打开收件箱
 * - 默认 ⌘⇧G：打开知识图谱
 * - Esc：关闭窄屏抽屉遮罩
 */
export function useShellShortcuts({
  overlayOpen,
  closeOverlays,
  toggleRail,
  togglePanel,
  toggleSearchPalette,
  onQuickCapture,
  onOpenInbox,
  onOpenGraph, onTodayJournal, onOpenCalendar, onOpenTasks,
}: UseShellShortcutsArgs): void {
  const [bindings, setBindings] = useState(() => resolveEffectiveKeybindings());

  useEffect(() => {
    return subscribeKeybindings(() => {
      setBindings(resolveEffectiveKeybindings());
    });
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && overlayOpen) {
        closeOverlays();
        return;
      }
      if (matchesKeybinding(e, bindings["capture.open"])) {
        e.preventDefault();
        onQuickCapture();
        return;
      }
      if (matchesKeybinding(e, bindings["rail.toggle"])) {
        e.preventDefault();
        toggleRail();
        return;
      }
      if (matchesKeybinding(e, bindings["search.open"])) {
        e.preventDefault();
        toggleSearchPalette("all");
        return;
      }
      if (matchesKeybinding(e, bindings["search.title"])) {
        e.preventDefault();
        toggleSearchPalette("title");
        return;
      }
      if (matchesKeybinding(e, bindings["panel.audit"])) {
        e.preventDefault();
        togglePanel();
        return;
      }
      if (matchesKeybinding(e, bindings["inbox.open"])) {
        e.preventDefault();
        onOpenInbox();
        return;
      }
      for (const [id, action] of [
        ["journal.today", onTodayJournal], ["calendar.open", onOpenCalendar], ["tasks.open", onOpenTasks],
      ] as const) {
        if (!matchesKeybinding(e, bindings[id])) continue;
        e.preventDefault();
        action();
        return;
      }
      if (onOpenGraph && matchesKeybinding(e, bindings["graph.open"])) {
        e.preventDefault();
        onOpenGraph();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    bindings,
    overlayOpen,
    closeOverlays,
    toggleRail,
    togglePanel,
    toggleSearchPalette,
    onQuickCapture,
    onOpenInbox,
    onOpenGraph, onTodayJournal, onOpenCalendar, onOpenTasks,
  ]);
}
