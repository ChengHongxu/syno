import assert from "node:assert/strict";
import test from "node:test";
import { KEYBINDINGS_KEY } from "../lib/commands.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import { getCommandShortcutText } from "./ShortcutHint.tsx";

test("快捷键提示按系统格式展示注册的默认快捷键", () => {
  assert.equal(getCommandShortcutText("capture.open", {}, false), "Alt+N");
  assert.equal(getCommandShortcutText("search.open", {}, true), "⌘K");
  assert.equal(getCommandShortcutText("rail.toggle", {}, false), "Ctrl+\\");
  assert.equal(getCommandShortcutText("unknown", {}, false), null);
});

test("快捷键提示读取已保存的用户覆盖，并回退到其他命令的默认值", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) {
        assert.equal(key, KEYBINDINGS_KEY);
        return JSON.stringify({ "capture.open": "ctrl+shift+y", "rail.toggle": "invalid" });
      },
    },
  });
  try {
    assert.equal(getCommandShortcutText("capture.open"), formatShortcut("Ctrl+Shift+Y"));
    assert.equal(getCommandShortcutText("rail.toggle"), formatShortcut("Mod+Backslash"));
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
