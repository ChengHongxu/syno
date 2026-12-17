import { Button, Select } from "@syno/ui";
import { lazy, Suspense, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import type { CommandId } from "../lib/commands.ts";
import { applyThemePref, readThemePref, resolveEffectiveTheme, type ThemePref } from "../lib/theme.ts";
import { getThemePresetTokens, type AppearanceConfig, type ThemePresetId } from "../lib/theme-appearance.ts";
import styles from "./PreferencesPanel.module.css";

const JournalConfigModal = lazy(() => import("../journal/JournalConfigModal.tsx"));

export type AppearanceSettings = AppearanceConfig & { customKeybindings: Partial<Record<CommandId, string>> };

export interface AppearancePanelProps {
  appearance: AppearanceSettings;
  updateAppearance: (patch: Partial<AppearanceSettings>, feedback: string) => void;
  feedback: ReactNode;
}

interface Props extends AppearancePanelProps {
  journal?: Pick<ComponentProps<typeof JournalConfigModal>, "token" | "spaces" | "nodes">;
  themePref?: ThemePref;
  onChangeTheme?: (pref: ThemePref) => void;
}

const THEME_OPTIONS = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const THEME_PACKS: ReadonlyArray<{ id: ThemePresetId; name: string; desc: string }> = [
  { id: "paper-ink", name: "纸与墨", desc: "暖白画布与深墨正文" },
  { id: "nordic-slate", name: "北欧石板", desc: "石板灰底与群青强调色" },
  { id: "forest-sage", name: "森林鼠尾草", desc: "低饱和草木配色" },
  { id: "warm-parchment", name: "暖羊皮纸", desc: "羊皮纸底色与棕褐墨迹" },
];

const ACCENT_PRESETS = [
  { label: "跟随主题", value: "", swatch: "var(--accent)" },
  { label: "群青蓝", value: "#2383e2", swatch: "#2383e2" },
  { label: "松柏绿", value: "#2d6a4f", swatch: "#2d6a4f" },
  { label: "琥珀金", value: "#b45309", swatch: "#b45309" },
  { label: "靛紫", value: "#6d28d9", swatch: "#6d28d9" },
  { label: "绯红", value: "#be123c", swatch: "#be123c" },
];

const AGENT_COLOR_PRESETS = [
  { label: "跟随主题", value: "", swatch: "var(--agent)" },
  { label: "深青绿", value: "#0f7a6c", swatch: "#0f7a6c" },
  { label: "翠绿", value: "#15803d", swatch: "#15803d" },
  { label: "湖蓝", value: "#0369a1", swatch: "#0369a1" },
  { label: "紫罗兰", value: "#7c3aed", swatch: "#7c3aed" },
];

const DEFAULT_FONT = "system-default";
const FONT_PRESETS = [
  { label: "系统默认无衬线", value: DEFAULT_FONT },
  { label: "人文衬线", value: "'Source Serif 4', 'Noto Serif SC', Georgia, serif" },
  { label: "等宽技术风", value: "'JetBrains Mono', 'SF Mono', monospace" },
];

function PreferenceRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <div className={styles.rowInfo}>
        <span className={styles.rowLabel}>{label}</span>
        {hint && <span className={styles.rowHint}>{hint}</span>}
      </div>
      <div className={styles.rowControl}>{children}</div>
    </div>
  );
}

function ColorChoices({ label, options, value, onChange }: {
  label: string;
  options: typeof ACCENT_PRESETS;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className={styles.swatchRow} role="group" aria-label={label}>
      {options.map((option) => (
        <Button key={option.value} type="button" size="sm" variant="ghost" className={styles.colorBtn}
          aria-pressed={value === option.value} onClick={() => onChange(option.value)}>
          <span className={styles.colorDot} style={{ backgroundColor: option.swatch }} aria-hidden />
          {option.label}
        </Button>
      ))}
    </div>
  );
}

export default function PreferencesPanel({ themePref, onChangeTheme, appearance, updateAppearance, feedback, journal }: Props) {
  const [journalOpen, setJournalOpen] = useState(false);
  const [localTheme, setLocalTheme] = useState(readThemePref);
  const activeTheme = themePref ?? localTheme;
  const [systemTheme, setSystemTheme] = useState(() => resolveEffectiveTheme("system"));
  const previewTheme = activeTheme === "system" ? systemTheme : activeTheme;
  const { themePreset, customTokens } = appearance;
  const font = customTokens["--font-body"] || DEFAULT_FONT;
  const fontOptions = FONT_PRESETS.some((entry) => entry.value === font) ? FONT_PRESETS : [...FONT_PRESETS, { label: "自定义字体", value: font }];

  useEffect(() => {
    const preference = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!preference) return;
    const sync = () => setSystemTheme(preference.matches ? "dark" : "light");
    sync();
    preference.addEventListener("change", sync);
    return () => preference.removeEventListener("change", sync);
  }, []);

  function setToken(key: "--accent" | "--agent" | "--font-body", value: string) {
    const next = { ...customTokens };
    if (value) next[key] = value;
    else delete next[key];
    updateAppearance({ customTokens: next }, "已更新外观偏好");
  }

  return (
    <section className={styles.panel} aria-label="外观与偏好">
      <header className={styles.header}>
        <h2 className={styles.title}>外观与偏好</h2>
        {(themePreset !== "paper-ink" || Object.keys(customTokens).length > 0) && (
          <Button type="button" variant="ghost" size="sm"
            onClick={() => updateAppearance({ themePreset: "paper-ink", customTokens: {} }, "已恢复默认纸与墨外观")}>
            恢复默认外观
          </Button>
        )}
      </header>
      {feedback}
      <div>
        <PreferenceRow label="明暗模式" hint="仅影响此设备的显示模式">
          <Select label="明暗模式" size="sm" wrapperClassName={styles.select} value={activeTheme} options={THEME_OPTIONS}
            onChange={(value) => {
              if (value !== "system" && value !== "light" && value !== "dark") return;
              setLocalTheme(value);
              (onChangeTheme ?? applyThemePref)(value);
            }} />
        </PreferenceRow>
        <PreferenceRow label="主题包" hint="为界面应用一组配色">
          <div className={styles.presetGrid} role="group" aria-label="主题包">
            {THEME_PACKS.map((pack) => {
              const tokens = getThemePresetTokens(pack.id, previewTheme);
              return (
                <Button key={pack.id} type="button" variant="ghost" size="sm" className={styles.presetBtn}
                  aria-pressed={themePreset === pack.id} title={pack.desc} data-testid={`theme-pack-${pack.id}`}
                  onClick={() => updateAppearance({ themePreset: pack.id }, "已切换主题包")}>
                  <span className={styles.presetSwatch} style={{ backgroundColor: tokens["--paper"] ?? "var(--tag-default-bg)" }} aria-hidden>
                    <span className={styles.colorDot} style={{ backgroundColor: tokens["--accent"] ?? "var(--tag-blue-ink)" }} />
                  </span>
                  {pack.name}
                </Button>
              );
            })}
          </div>
        </PreferenceRow>
        <PreferenceRow label="强调色" hint="用于焦点、选中项和主要操作">
          <ColorChoices label="强调色" options={ACCENT_PRESETS} value={customTokens["--accent"] ?? ""}
            onChange={(value) => setToken("--accent", value)} />
        </PreferenceRow>
        <PreferenceRow label="Agent 笔迹色" hint="用于标记 Agent 的编辑、提案和在线状态">
          <ColorChoices label="Agent 笔迹色" options={AGENT_COLOR_PRESETS} value={customTokens["--agent"] ?? ""}
            onChange={(value) => setToken("--agent", value)} />
        </PreferenceRow>
        <PreferenceRow label="默认正文字体" hint="应用于文档正文">
          <Select label="默认正文字体" size="sm" wrapperClassName={styles.select} value={font} options={fontOptions}
            onChange={(value) => {
              if (typeof value === "string") setToken("--font-body", value === DEFAULT_FONT ? "" : value);
            }} />
        </PreferenceRow>
        {journal && <PreferenceRow label="日记、日历与任务">
          <Button type="button" size="sm" aria-expanded={journalOpen} onClick={() => setJournalOpen(!journalOpen)}>
            {journalOpen ? "收起设置" : "打开设置"}
          </Button>
        </PreferenceRow>}
      </div>
      {journalOpen && journal && <Suspense fallback={<p role="status">正在加载日记设置…</p>}>
        <JournalConfigModal {...journal} embedded onClose={() => setJournalOpen(false)} />
      </Suspense>}
    </section>
  );
}
