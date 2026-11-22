import { useEffect, useState } from "react";
import { applyThemePref, readThemePref, type ThemePref } from "../lib/theme.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import styles from "./PreferencesPanel.module.css";

export type DefaultFontPref = "sans" | "serif" | "mono";

const FONT_STORAGE_KEY = "syno-default-font";

function readFontPref(): DefaultFontPref {
  try {
    const raw = localStorage.getItem(FONT_STORAGE_KEY);
    if (raw === "sans" || raw === "serif" || raw === "mono") return raw;
  } catch {
    // 隐私模式或禁用存储时回退默认无衬线
  }
  return "sans";
}

function saveFontPref(font: DefaultFontPref): void {
  document.documentElement.dataset.defaultFont = font;
  try {
    localStorage.setItem(FONT_STORAGE_KEY, font);
  } catch {
    // 忽略存储写入异常
  }
}

export interface PreferencesPanelProps {
  themePref?: ThemePref;
  onChangeTheme?: (pref: ThemePref) => void;
}

const THEME_OPTIONS: Array<{ id: ThemePref; label: string }> = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

const FONT_OPTIONS: Array<{ id: DefaultFontPref; label: string; sampleClass: string | undefined }> = [
  { id: "sans", label: "无衬线", sampleClass: styles.sampleSans },
  { id: "serif", label: "衬线", sampleClass: styles.sampleSerif },
  { id: "mono", label: "等宽", sampleClass: styles.sampleMono },
];

const SHORTCUT_ITEMS: Array<{ label: string; spec: string }> = [
  { label: "快速搜索与命令面板", spec: "Mod+K" },
  { label: "新建空白文档", spec: "Alt+N" },
  { label: "折叠或展开左侧边栏", spec: "Mod+\\" },
  { label: "唤起块插入斜杠菜单", spec: "/" },
  { label: "插入页面双向链接", spec: "[[" },
  { label: "提交评论或保存表单", spec: "Mod+Enter" },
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

export default function PreferencesPanel({ themePref, onChangeTheme }: PreferencesPanelProps) {
  const [localTheme, setLocalTheme] = useState<ThemePref>(() => themePref ?? readThemePref());
  const [fontPref, setFontPref] = useState<DefaultFontPref>(() => readFontPref());

  useEffect(() => {
    if (themePref) setLocalTheme(themePref);
  }, [themePref]);

  const activeTheme = themePref ?? localTheme;

  function handleThemeSelect(next: ThemePref) {
    setLocalTheme(next);
    if (onChangeTheme) {
      onChangeTheme(next);
    } else {
      applyThemePref(next);
    }
  }

  function handleFontSelect(next: DefaultFontPref) {
    setFontPref(next);
    saveFontPref(next);
  }

  return (
    <section className={styles.panel} role="region" aria-label="偏好设置">
      <div className={styles.body}>
        <header className={styles.pageIntro}>
          <h2 className={styles.pageTitle}>偏好设置</h2>
          <p className={styles.pageDesc}>调整当前设备上的外观主题、默认排版字体与操作体验。</p>
        </header>

        <section className={styles.section} aria-labelledby="pref-appearance-heading">
          <h3 id="pref-appearance-heading" className={styles.sectionTitle}>外观与排版</h3>

          <div className={styles.row}>
            <div className={styles.rowInfo}>
              <span className={styles.rowLabel}>外观主题</span>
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

          <div className={styles.row}>
            <div className={styles.rowInfo}>
              <div className={styles.labelLine}>
                <span className={styles.rowLabel}>默认字体风格</span>
                <span className={styles.localTag}>当前浏览器生效</span>
              </div>
              <span className={styles.rowHint}>设置正文阅读与新建页面偏好的默认字体族</span>
            </div>
            <div className={styles.segmented} role="radiogroup" aria-label="默认字体风格">
              {FONT_OPTIONS.map((opt) => {
                const selected = fontPref === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={styles.segBtn}
                    data-active={selected ? "true" : undefined}
                    onClick={() => handleFontSelect(opt.id)}
                  >
                    <span className={opt.sampleClass} aria-hidden="true">Aa</span>
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="pref-lang-heading">
          <h3 id="pref-lang-heading" className={styles.sectionTitle}>语言与地区</h3>

          <div className={styles.row}>
            <div className={styles.rowInfo}>
              <span className={styles.rowLabel}>界面语言</span>
              <span className={styles.rowHint}>当前版本提供完整中文界面，多语言包将在后续版本开放切换</span>
            </div>
            <div className={styles.langValue}>
              <span className={styles.langBadge}>简体中文</span>
              <span className={styles.localTag}>扩展预留</span>
            </div>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="pref-shortcuts-heading">
          <h3 id="pref-shortcuts-heading" className={styles.sectionTitle}>常用快捷键速览</h3>
          <div className={styles.shortcutGrid}>
            {SHORTCUT_ITEMS.map((item) => (
              <div key={item.label} className={styles.shortcutRow}>
                <span className={styles.shortcutLabel}>{item.label}</span>
                <kbd className={styles.kbd}>
                  {item.spec === "/" || item.spec === "[[" ? item.spec : formatShortcut(item.spec)}
                </kbd>
              </div>
            ))}
          </div>
        </section>
      </div>
    </section>
  );
}
