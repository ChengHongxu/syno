import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import {
  CALLOUT_NOTION_TONES,
  CALLOUT_SEMANTIC_TONES,
  DEFAULT_CALLOUT_ICON,
  type CalloutTone,
} from "@syno/editor";
import styles from "./CalloutView.module.css";

const PRESET_EMOJIS = [
  "💡", "📌", "⚠️", "🔥", "✅",
  "❌", "📝", "🎯", "🚀", "💬",
  "🔍", "⭐", "🔒", "🛠️", "📊",
  "🎉", "📣", "🧠", "🧭", "💎",
] as const;

const TONE_LABELS: Record<CalloutTone, string> = {
  // Notion 色调
  default: "默认",
  gray: "灰色",
  brown: "棕色",
  orange: "橙色",
  yellow: "黄色",
  green: "绿色",
  blue: "蓝色",
  purple: "紫色",
  pink: "粉色",
  red: "红色",
  // 语义色调
  note: "便签",
  info: "信息",
  tip: "提示",
  warn: "注意",
  warning: "警告",
  danger: "危险",
  success: "成功",
};

export function CalloutView({ node, updateAttributes, editor }: NodeViewProps) {
  const tone = (String(node.attrs["tone"] ?? "note") || "note") as CalloutTone;
  const icon =
    typeof node.attrs["icon"] === "string" && node.attrs["icon"].length > 0
      ? node.attrs["icon"]
      : DEFAULT_CALLOUT_ICON;
  const editable = editor.isEditable;

  const [openMenu, setOpenMenu] = useState<{
    kind: "emoji" | "tone";
    left: number;
    top: number;
  } | null>(null);
  const [customEmoji, setCustomEmoji] = useState("");
  const iconBtnRef = useRef<HTMLButtonElement>(null);
  const toneBtnRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const toggleMenu = (kind: "emoji" | "tone", trigger: HTMLElement | null) => {
    setOpenMenu((cur) => {
      if (cur?.kind === kind) return null;
      const rect = trigger?.getBoundingClientRect();
      if (!rect) return { kind, left: 16, top: 80 };
      const popW = kind === "emoji" ? 228 : 210;
      const popH = kind === "emoji" ? 236 : 310;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = kind === "tone" ? rect.right - popW : rect.left;
      let top = rect.bottom + 6;
      if (left + popW > vw - 12) left = vw - popW - 12;
      if (left < 12) left = 12;
      if (top + popH > vh - 12) top = Math.max(12, rect.top - popH - 6);
      return { kind, left, top };
    });
  };

  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (
        popoverRef.current?.contains(t) ||
        iconBtnRef.current?.contains(t) ||
        toneBtnRef.current?.contains(t)
      ) {
        return;
      }
      setOpenMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    const onScroll = () => setOpenMenu(null);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onScroll);
    };
  }, [openMenu]);

  const pickEmoji = (next: string) => {
    const clean = next.trim();
    if (!clean) return;
    updateAttributes({ icon: Array.from(clean).slice(0, 4).join("") });
    setCustomEmoji("");
    setOpenMenu(null);
  };

  const pickTone = (next: CalloutTone) => {
    updateAttributes({ tone: next });
    setOpenMenu(null);
  };

  return (
    <NodeViewWrapper
      className={styles.callout}
      data-type="callout"
      data-tone={tone}
      data-icon={icon}
      data-menu-open={openMenu ? "true" : undefined}
    >
      <div className={styles.iconCol} contentEditable={false}>
        <button
          ref={iconBtnRef}
          type="button"
          className={styles.iconBtn}
          disabled={!editable}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!editable) return;
            toggleMenu("emoji", e.currentTarget);
          }}
          aria-label="更换强调块图标"
          title={editable ? "更换图标" : undefined}
          data-testid="callout-icon-btn"
        >
          <span className={styles.iconGlyph}>{icon}</span>
        </button>

        {openMenu?.kind === "emoji" &&
          createPortal(
            <div
              ref={popoverRef}
              className={styles.popover}
              style={{ left: openMenu.left, top: openMenu.top }}
              role="dialog"
              aria-label="选择强调块图标"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className={styles.popoverTitle}>选择图标</div>
              <div className={styles.emojiGrid}>
                {PRESET_EMOJIS.map((em) => (
                  <button
                    key={em}
                    type="button"
                    className={styles.emojiCell}
                    data-active={em === icon ? "true" : undefined}
                    onClick={() => pickEmoji(em)}
                    aria-label={`选择图标 ${em}`}
                  >
                    {em}
                  </button>
                ))}
              </div>
              <form
                className={styles.customRow}
                onSubmit={(e) => {
                  e.preventDefault();
                  pickEmoji(customEmoji);
                }}
              >
                <input
                  type="text"
                  className={styles.customInput}
                  value={customEmoji}
                  onChange={(e) => setCustomEmoji(e.target.value)}
                  placeholder="输入自定义 Emoji…"
                  aria-label="输入自定义 Emoji"
                />
                <button type="submit" className={styles.customApply}>
                  应用
                </button>
              </form>
            </div>,
            document.body,
          )}
      </div>

      <NodeViewContent className={styles.content} />

      {editable && (
        <div className={styles.controls} contentEditable={false}>
          <button
            ref={toneBtnRef}
            type="button"
            className={styles.toneBtn}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              toggleMenu("tone", e.currentTarget);
            }}
            aria-label="切换强调块色调"
            title="切换色调"
            data-testid="callout-tone-btn"
          >
            <span className={styles.toneDot} data-tone={tone} />
            <span className={styles.toneLabel}>{TONE_LABELS[tone] ?? tone}</span>
          </button>

          {openMenu?.kind === "tone" &&
            createPortal(
              <div
                ref={popoverRef}
                className={`${styles.popover} ${styles.tonePopover}`}
                style={{ left: openMenu.left, top: openMenu.top }}
                role="menu"
                aria-label="选择强调块色调"
                onMouseDown={(e) => e.stopPropagation()}
              >
                <div className={styles.popoverTitle}>色调</div>
                <div className={styles.toneGrid}>
                  {CALLOUT_NOTION_TONES.map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="menuitem"
                      className={styles.toneOption}
                      data-tone-option={t}
                      data-active={t === tone ? "true" : undefined}
                      onClick={() => pickTone(t)}
                    >
                      <span className={styles.toneSwatch} data-tone={t} />
                      <span>{TONE_LABELS[t]}</span>
                    </button>
                  ))}
                </div>
                <div className={styles.popoverDivider} />
                <div className={styles.popoverTitle}>语义</div>
                <div className={styles.toneGrid}>
                  {CALLOUT_SEMANTIC_TONES.map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="menuitem"
                      className={styles.toneOption}
                      data-tone-option={t}
                      data-active={t === tone ? "true" : undefined}
                      onClick={() => pickTone(t)}
                    >
                      <span className={styles.toneSwatch} data-tone={t} />
                      <span>{TONE_LABELS[t]}</span>
                    </button>
                  ))}
                </div>
              </div>,
              document.body,
            )}
        </div>
      )}
    </NodeViewWrapper>
  );
}
