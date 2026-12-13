import { useCallback, useEffect, useState } from "react";
import { callOp } from "../lib/api.ts";
import {
  applyAppearance,
  applyThemePref,
  isThemePresetId,
  readSavedAppearance,
  readThemePref,
  sanitizeCustomTokens,
  type ThemePref,
  type ThemePresetId,
} from "../lib/theme.ts";
import {
  COMMAND_DEFINITIONS,
  eventToKeybinding,
  readKeybindingOverrides,
  resolveEffectiveKeybindings,
  saveKeybindingOverrides,
  type CommandId,
} from "../lib/commands.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import styles from "./PreferencesPanel.module.css";
import sharedStyles from "./SettingsPanelShared.module.css";

export interface PreferencesPanelProps {
  token?: string;
  themePref?: ThemePref;
  onChangeTheme?: (pref: ThemePref) => void;
}

const THEME_OPTIONS: Array<{ id: ThemePref; label: string }> = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

const THEME_PACKS: ReadonlyArray<{
  id: ThemePresetId;
  name: string;
  desc: string;
  paperPreview: string;
  accentPreview: string;
}> = [
  {
    id: "paper-ink",
    name: "纸与墨（默认）",
    desc: "暖白画布与深墨正文，经典克制",
    paperPreview: "#fdfcfb",
    accentPreview: "#2383e2",
  },
  {
    id: "nordic-slate",
    name: "北欧石板",
    desc: "清冷石板灰底与澄澈群青强调",
    paperPreview: "#f7f9fb",
    accentPreview: "#2563eb",
  },
  {
    id: "forest-sage",
    name: "森林鼠尾草",
    desc: "低饱和草木浅绿与舒缓阅读对比",
    paperPreview: "#f6f9f6",
    accentPreview: "#2d6a4f",
  },
  {
    id: "warm-parchment",
    name: "暖羊皮纸",
    desc: "温和羊皮纸底色与棕褐墨迹",
    paperPreview: "#fbf6ec",
    accentPreview: "#9a5b13",
  },
];

const ACCENT_PRESETS: ReadonlyArray<{ label: string; value: string; swatch: string }> = [
  { label: "跟随主题", value: "", swatch: "var(--accent)" },
  { label: "群青蓝", value: "#2383e2", swatch: "#2383e2" },
  { label: "松柏绿", value: "#2d6a4f", swatch: "#2d6a4f" },
  { label: "琥珀金", value: "#b45309", swatch: "#b45309" },
  { label: "靛紫", value: "#6d28d9", swatch: "#6d28d9" },
  { label: "绯红", value: "#be123c", swatch: "#be123c" },
];

const AGENT_COLOR_PRESETS: ReadonlyArray<{ label: string; value: string; swatch: string }> = [
  { label: "跟随主题", value: "", swatch: "var(--agent)" },
  { label: "深青绿", value: "#0f7a6c", swatch: "#0f7a6c" },
  { label: "翠绿", value: "#15803d", swatch: "#15803d" },
  { label: "湖蓝", value: "#0369a1", swatch: "#0369a1" },
  { label: "紫罗兰", value: "#7c3aed", swatch: "#7c3aed" },
];

const FONT_PRESETS: ReadonlyArray<{ id: string; label: string; value: string }> = [
  { id: "default", label: "系统默认无衬线", value: "" },
  {
    id: "serif",
    label: "人文衬线",
    value: "'Source Serif 4', 'Noto Serif SC', Georgia, serif",
  },
  {
    id: "mono",
    label: "等宽技术风",
    value: "'JetBrains Mono', 'SF Mono', monospace",
  },
];

const STATIC_EDITOR_HINTS: ReadonlyArray<{ label: string; spec: string }> = [
  { label: "唤起块插入斜杠菜单", spec: "/" },
  { label: "插入页面双向链接", spec: "[[" },
  { label: "关闭当前弹层或抽屉", spec: "Esc" },
];

function ThemeIcon({ kind }: { kind: ThemePref }) {
  if (kind === "light") {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
      </svg>
    );
  }
  if (kind === "dark") {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

export default function PreferencesPanel({
  token,
  themePref,
  onChangeTheme,
}: PreferencesPanelProps) {
  const [localTheme, setLocalTheme] = useState<ThemePref>(() => themePref ?? readThemePref());
  const [themePreset, setThemePreset] = useState<ThemePresetId>(
    () => readSavedAppearance().themePreset,
  );
  const [customTokens, setCustomTokens] = useState<Record<string, string>>(
    () => readSavedAppearance().customTokens,
  );
  const [keyOverrides, setKeyOverrides] = useState<Partial<Record<CommandId, string>>>(() =>
    readKeybindingOverrides(),
  );
  const [recordingId, setRecordingId] = useState<CommandId | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (themePref) setLocalTheme(themePref);
  }, [themePref]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    callOp<{
      themePreset?: string;
      customTokens?: Record<string, string>;
      customKeybindings?: Record<string, string>;
    }>("appearance.get", {}, token)
      .then((res) => {
        if (cancelled) return;
        const preset = isThemePresetId(res.themePreset) ? res.themePreset : "paper-ink";
        const tokens = sanitizeCustomTokens(res.customTokens);
        setThemePreset(preset);
        setCustomTokens(tokens);
        applyAppearance({ themePreset: preset, customTokens: tokens });
        if (res.customKeybindings) {
          const saved = saveKeybindingOverrides(res.customKeybindings);
          setKeyOverrides(saved);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token]);

  const persistAppearance = useCallback(
    async (
      nextPreset: ThemePresetId,
      nextTokens: Record<string, string>,
      nextKeys: Partial<Record<CommandId, string>>,
      feedback?: string,
    ) => {
      const cleanedTokens = sanitizeCustomTokens(nextTokens);
      applyAppearance({ themePreset: nextPreset, customTokens: cleanedTokens });
      const cleanedKeys = saveKeybindingOverrides(nextKeys);
      setErrorMsg(null);
      if (feedback) setStatusMsg(feedback);

      if (!token) return;
      try {
        await callOp(
          "appearance.update",
          {
            themePreset: nextPreset,
            customTokens: cleanedTokens,
            customKeybindings: cleanedKeys,
          },
          token,
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "同步外观偏好到服务端失败（已在本地生效）");
      }
    },
    [token],
  );

  // 录制快捷键键盘监听
  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingId(null);
        return;
      }
      const nextSpec = eventToKeybinding(e);
      if (!nextSpec) return;

      const effective = resolveEffectiveKeybindings(keyOverrides);
      const conflict = COMMAND_DEFINITIONS.find(
        (cmd) => cmd.id !== recordingId && effective[cmd.id] === nextSpec,
      );
      if (conflict) {
        setErrorMsg(`快捷键 ${formatShortcut(nextSpec)} 与「${conflict.label}」冲突，请换用其他组合键`);
        return;
      }

      const def = COMMAND_DEFINITIONS.find((cmd) => cmd.id === recordingId);
      const nextOverrides: Partial<Record<CommandId, string>> = { ...keyOverrides };
      if (def && nextSpec === def.defaultShortcut) {
        delete nextOverrides[recordingId];
      } else {
        nextOverrides[recordingId] = nextSpec;
      }
      setKeyOverrides(nextOverrides);
      setRecordingId(null);
      void persistAppearance(
        themePreset,
        customTokens,
        nextOverrides,
        `已更新「${def?.label ?? recordingId}」快捷键为 ${formatShortcut(nextSpec)}`,
      );
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingId, keyOverrides, themePreset, customTokens, persistAppearance]);

  const activeTheme = themePref ?? localTheme;
  const effectiveBindings = resolveEffectiveKeybindings(keyOverrides);

  function handleThemeSelect(next: ThemePref) {
    setLocalTheme(next);
    if (onChangeTheme) {
      onChangeTheme(next);
    } else {
      applyThemePref(next);
    }
  }

  function handleSelectPreset(nextPreset: ThemePresetId) {
    setThemePreset(nextPreset);
    void persistAppearance(nextPreset, customTokens, keyOverrides, "已切换主题包");
  }

  function handleTokenChange(key: "--accent" | "--agent" | "--font-body", value: string) {
    const nextTokens = { ...customTokens };
    if (!value) {
      delete nextTokens[key];
    } else {
      nextTokens[key] = value;
    }
    setCustomTokens(nextTokens);
    void persistAppearance(themePreset, nextTokens, keyOverrides, "已更新自定义外观令牌");
  }

  function handleResetAppearance() {
    setThemePreset("paper-ink");
    setCustomTokens({});
    void persistAppearance("paper-ink", {}, keyOverrides, "已恢复默认纸与墨外观");
  }

  function handleResetSingleShortcut(id: CommandId) {
    const next = { ...keyOverrides };
    delete next[id];
    setKeyOverrides(next);
    void persistAppearance(themePreset, customTokens, next, "已恢复默认快捷键");
  }

  function handleResetAllShortcuts() {
    setKeyOverrides({});
    setRecordingId(null);
    void persistAppearance(themePreset, customTokens, {}, "已恢复全部默认快捷键");
  }

  return (
    <section className={styles.panel} role="region" aria-label="偏好设置">
      <div className={styles.body}>
        <header className={styles.pageIntro}>
          <h2 className={styles.pageTitle}>偏好设置</h2>
          <p className={styles.pageDesc}>
            设置明暗外观、主题配色方案与个人快捷键（自动同步至账户）
          </p>
        </header>

        {statusMsg && <div className={styles.statusMsg}>{statusMsg}</div>}
        {errorMsg && (
          <div className={styles.errorMsg} role="alert">
            {errorMsg}
          </div>
        )}

        <section className={styles.section} aria-labelledby="pref-appearance-heading">
          <div className={styles.sectionHeaderRow}>
            <h3 id="pref-appearance-heading" className={styles.sectionTitlePlain}>
              外观与主题包
            </h3>
            {(themePreset !== "paper-ink" || Object.keys(customTokens).length > 0) && (
              <button type="button" className={styles.resetBtn} onClick={handleResetAppearance}>
                恢复默认外观
              </button>
            )}
          </div>

          <div className={styles.row}>
            <div className={styles.rowInfo}>
              <span className={styles.rowLabel}>明暗模式</span>
              <span className={styles.rowHint}>选择同知在此设备上的明暗显示模式</span>
            </div>
            <div className={styles.segmented} role="radiogroup" aria-label="外观主题">
              {THEME_OPTIONS.map((opt) => {
                const selected = activeTheme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={styles.segBtn}
                    data-active={selected ? "true" : undefined}
                    onClick={() => handleThemeSelect(opt.id)}
                  >
                    <ThemeIcon kind={opt.id} />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.presetGrid} role="radiogroup" aria-label="主题包预设">
            {THEME_PACKS.map((pack) => {
              const active = themePreset === pack.id;
              return (
                <button
                  key={pack.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={styles.presetCard}
                  data-active={active ? "true" : undefined}
                  data-testid={`theme-pack-${pack.id}`}
                  onClick={() => handleSelectPreset(pack.id)}
                >
                  <span
                    className={styles.presetSwatch}
                    style={{ backgroundColor: pack.paperPreview }}
                    aria-hidden
                  >
                    <span
                      className={styles.presetDot}
                      style={{ backgroundColor: pack.accentPreview }}
                    />
                  </span>
                  <span className={styles.presetInfo}>
                    <span className={styles.presetName}>{pack.name}</span>
                    <span className={styles.presetDesc}>{pack.desc}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <section className={styles.section} aria-labelledby="pref-tokens-heading">
          <h3 id="pref-tokens-heading" className={styles.sectionTitle}>
            自定义配色与字体
          </h3>

          <div className={styles.row}>
            <div className={styles.rowInfo}>
              <span className={styles.rowLabel}>强调色</span>
              <span className={styles.rowHint}>用于焦点环、选中态与主要操作标识</span>
            </div>
            <div className={styles.swatchRow}>
              {ACCENT_PRESETS.map((opt) => {
                const active = (customTokens["--accent"] ?? "") === opt.value;
                return (
                  <button
                    key={opt.label}
                    type="button"
                    className={styles.colorBtn}
                    data-active={active ? "true" : undefined}
                    onClick={() => handleTokenChange("--accent", opt.value)}
                  >
                    <span
                      className={styles.colorDot}
                      style={{ backgroundColor: opt.swatch }}
                      aria-hidden
                    />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowInfo}>
              <span className={styles.rowLabel}>Agent 笔迹色</span>
              <span className={styles.rowHint}>用于区分 Agent 块级痕迹、提案与在线徽标</span>
            </div>
            <div className={styles.swatchRow}>
              {AGENT_COLOR_PRESETS.map((opt) => {
                const active = (customTokens["--agent"] ?? "") === opt.value;
                return (
                  <button
                    key={opt.label}
                    type="button"
                    className={styles.colorBtn}
                    data-active={active ? "true" : undefined}
                    onClick={() => handleTokenChange("--agent", opt.value)}
                  >
                    <span
                      className={styles.colorDot}
                      style={{ backgroundColor: opt.swatch }}
                      aria-hidden
                    />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowInfo}>
              <span className={styles.rowLabel}>默认正文字体</span>
              <span className={styles.rowHint}>设置阅读文档时使用的字体</span>
            </div>
            <div className={styles.segmented} role="radiogroup" aria-label="正文字体">
              {FONT_PRESETS.map((opt) => {
                const active = (customTokens["--font-body"] ?? "") === opt.value;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={styles.segBtn}
                    data-active={active ? "true" : undefined}
                    onClick={() => handleTokenChange("--font-body", opt.value)}
                  >
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="pref-shortcuts-heading">
          <div className={styles.sectionHeaderRow}>
            <h3 id="pref-shortcuts-heading" className={styles.sectionTitlePlain}>
              自定义快捷键绑定（点击录制）
            </h3>
            {Object.keys(keyOverrides).length > 0 && (
              <button
                type="button"
                className={styles.resetBtn}
                onClick={handleResetAllShortcuts}
              >
                全部恢复默认
              </button>
            )}
          </div>

          <div className={styles.shortcutGrid}>
            {COMMAND_DEFINITIONS.map((cmd) => {
              const current = effectiveBindings[cmd.id];
              const isCustom = Boolean(keyOverrides[cmd.id]);
              const isRecording = recordingId === cmd.id;
              return (
                <div key={cmd.id} className={styles.shortcutRow}>
                  <span className={styles.shortcutLabel} title={cmd.description}>
                    {cmd.label}
                  </span>
                  <span className={styles.shortcutControls}>
                    <button
                      type="button"
                      className={styles.kbdBtn}
                      data-recording={isRecording ? "true" : undefined}
                      data-testid={`shortcut-btn-${cmd.id}`}
                      onClick={() => {
                        setErrorMsg(null);
                        setRecordingId(isRecording ? null : cmd.id);
                      }}
                    >
                      {isRecording ? "按下新组合键…" : formatShortcut(current)}
                    </button>
                    {isCustom && !isRecording && (
                      <button
                        type="button"
                        className={styles.resetBtn}
                        onClick={() => handleResetSingleShortcut(cmd.id)}
                      >
                        重置
                      </button>
                    )}
                  </span>
                </div>
              );
            })}

            {STATIC_EDITOR_HINTS.map((item) => (
              <div key={item.label} className={styles.shortcutRow}>
                <span className={styles.shortcutLabel}>{item.label}</span>
                <kbd className={styles.kbd}>
                  {item.spec === "/" || item.spec === "[[" ? item.spec : formatShortcut(item.spec)}
                </kbd>
              </div>
            ))}
          </div>
        </section>

        <details className={sharedStyles.details}>
          <summary>开发者参考：自定义主题 CSS 变量</summary>
          <p>强调色对应 <code>--accent</code>，Agent 笔迹色对应 <code>--agent</code>，默认正文字体对应 <code>--font-body</code>。自定义值须符合主题变量的允许范围。</p>
        </details>
      </div>
    </section>
  );
}
