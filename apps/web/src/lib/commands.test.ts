import assert from "node:assert/strict";
import test from "node:test";
import {
  eventToKeybinding,
  matchesKeybinding,
  normalizeKeybinding,
  resolveEffectiveKeybindings,
  sanitizeKeybindingOverrides,
} from "./commands.ts";
import { buildUserThemeCss, sanitizeCustomTokens } from "./theme.ts";

test("commands：快捷键规范化与跨平台匹配（含 macOS ⌥N 死键与 Backslash）", () => {
  assert.equal(normalizeKeybinding("mod+k"), "Mod+K");
  assert.equal(normalizeKeybinding("cmd+shift+g"), "Mod+Shift+G");
  assert.equal(normalizeKeybinding("mod+\\"), "Mod+Backslash");
  assert.equal(normalizeKeybinding("k"), null); // 全局快捷键必须带修饰键

  // macOS 上 ⌥N 产生死键字符 "Dead" / "˜"，靠 code === "KeyN" 稳定命中
  assert.equal(
    matchesKeybinding(
      { metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, key: "˜", code: "KeyN" },
      "Alt+N",
      true,
    ),
    true,
  );

  assert.equal(
    matchesKeybinding(
      { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: "\\", code: "Backslash" },
      "Mod+Backslash",
      true,
    ),
    true,
  );

  // Shift 多按时不误命中
  assert.equal(
    matchesKeybinding(
      { metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, key: "k", code: "KeyK" },
      "Mod+K",
      true,
    ),
    false,
  );

  assert.equal(
    eventToKeybinding({
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
      key: "G",
      code: "KeyG",
    }),
    "Mod+Shift+G",
  );

  assert.equal(
    eventToKeybinding({
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      key: "a",
      code: "KeyA",
    }),
    null,
  );
});

test("commands：清洗并合并用户快捷键覆写", () => {
  const cleaned = sanitizeKeybindingOverrides({
    "graph.open": "mod+shift+m",
    "inbox.open": "mod+shift+y",
    "unknown.cmd": "Mod+Z",
    "search.open": "invalid;injection",
  });

  assert.deepEqual(cleaned, { "graph.open": "Mod+Shift+M", "inbox.open": "Mod+Shift+Y" });

  const eff = resolveEffectiveKeybindings(cleaned);
  assert.equal(eff["graph.open"], "Mod+Shift+M");
  assert.equal(eff["search.open"], "Mod+K");
  assert.equal(eff["rail.toggle"], "Mod+Backslash");
  assert.equal(eff["panel.audit"], "Alt+Shift+K");
  assert.equal(eff["inbox.open"], "Mod+Shift+Y");
  assert.equal(resolveEffectiveKeybindings({})["inbox.open"], "Alt+Shift+J");
});

test("theme：CSS 令牌覆写严格白名单清洗，阻断 CSS 注入与非白名单变量", () => {
  const safe = sanitizeCustomTokens({
    "--accent": "#2563eb",
    "--agent": "rgb(15, 122, 108)",
    "--font-body": "'Source Serif 4', Georgia, serif",
    "--paper": "url(https://evil.test/x.png)",
    "--surface": "#fff; } body { display: none",
    "--ink": "expression(alert(1))",
    "--font-mono": "monospace</style><script>alert(1)</script>",
    "--z-modal": "99999",
    "--evil-var": "#000000",
  });

  assert.deepEqual(safe, {
    "--accent": "#2563eb",
    "--agent": "rgb(15, 122, 108)",
    "--font-body": "'Source Serif 4', Georgia, serif",
  });
});

test("theme：buildUserThemeCss 生成 @layer user-theme 且保留暗色适配与默认零开销", () => {
  // 默认纸与墨且无覆写 → 返回空串，不注入多余 style
  assert.equal(
    buildUserThemeCss({ themePreset: "paper-ink", customTokens: {} }),
    "",
  );

  const css = buildUserThemeCss({
    themePreset: "nordic-slate",
    customTokens: {
      "--accent": "#2563eb",
      "--paper": "javascript:alert(1)", // 应被自动清洗丢弃
    },
  });

  assert.match(css, /^@layer user-theme \{/);
  assert.match(css, /--accent: #2563eb;/);
  assert.match(css, /:root\[data-theme="dark"\]/);
  assert.match(css, /prefers-color-scheme: dark/);
  assert.doesNotMatch(css, /javascript:/);
});

test("registers remappable shortcuts for journals, calendar and tasks", () => {
  const defaults = resolveEffectiveKeybindings({});
  assert.equal(defaults["journal.today"], "Alt+J");
  assert.equal(defaults["calendar.open"], "Alt+C");
  assert.equal(defaults["tasks.open"], "Alt+T");
  assert.equal(resolveEffectiveKeybindings({ "journal.today": "Alt+D" })["journal.today"], "Alt+D");
});
