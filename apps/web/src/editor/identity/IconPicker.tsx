import { useEffect, useRef, useState } from "react";
import styles from "./IconPicker.module.css";

interface EmojiGroup {
  label: string;
  items: readonly string[];
}

const EMOJI_GROUPS: readonly EmojiGroup[] = [
  {
    label: "常用",
    items: [
      "📘", "📝", "🧭", "📌", "⭐", "✨", "🔥", "💡",
      "🎯", "🚀", "⚡", "🎉", "❤️", "🌈", "🌿", "☕",
    ],
  },
  {
    label: "文档与知识",
    items: [
      "📄", "📚", "🗂️", "📋", "📊", "📈", "🗓️", "🔖",
      "🔍", "🧠", "🗺️", "📐", "✏️", "🖋️", "📰", "🏷️",
    ],
  },
  {
    label: "产品与工程",
    items: [
      "💻", "🛠️", "⚙️", "🧩", "🧪", "🔐", "🌐", "📡",
      "🤖", "📦", "🐛", "🚢", "🎨", "📱", "🖥️", "🗄️",
    ],
  },
  {
    label: "状态与团队",
    items: [
      "✅", "🚧", "⏳", "⚠️", "💬", "📣", "🤝", "👥",
      "🏆", "💎", "🧭", "🔔", "📥", "📤", "🌟", "🏔️",
    ],
  },
];

interface Props {
  currentIcon: string | null;
  onSelect: (icon: string | null) => void;
  onClose: () => void;
}

export default function IconPicker({ currentIcon, onSelect, onClose }: Props) {
  const [customValue, setCustomValue] = useState("");
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const applyCustom = () => {
    const trimmed = customValue.trim();
    if (!trimmed) return;
    // 取首段可见字素，避免粘贴整段长文把图标撑坏
    const seg =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? [...new Intl.Segmenter("zh-CN", { granularity: "grapheme" }).segment(trimmed)]
            .slice(0, 2)
            .map((s) => s.segment)
            .join("")
        : [...trimmed].slice(0, 2).join("");
    if (seg) {
      onSelect(seg);
      onClose();
    }
  };

  return (
    <div
      ref={popRef}
      className={styles.popover}
      role="dialog"
      aria-label="选择页面图标"
      data-testid="icon-picker"
      onClick={(e) => e.stopPropagation()}
    >
      <div className={styles.header}>
        <span className={styles.title}>图标</span>
        {currentIcon && (
          <button
            type="button"
            className={styles.removeBtn}
            data-testid="icon-remove-btn"
            onClick={() => {
              onSelect(null);
              onClose();
            }}
          >
            移除图标
          </button>
        )}
      </div>

      <div className={styles.customRow}>
        <input
          type="text"
          className={styles.customInput}
          value={customValue}
          onChange={(e) => setCustomValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              applyCustom();
            }
          }}
          placeholder="输入自定义 Emoji…"
          aria-label="自定义 Emoji"
          data-testid="icon-custom-input"
        />
        <button
          type="button"
          className={styles.applyBtn}
          onClick={applyCustom}
          disabled={!customValue.trim()}
        >
          应用
        </button>
      </div>

      <div className={styles.body}>
        {EMOJI_GROUPS.map((group) => (
          <div key={group.label} className={styles.group}>
            <div className={styles.groupLabel}>{group.label}</div>
            <div className={styles.grid}>
              {group.items.map((emoji, idx) => (
                <button
                  key={`${group.label}-${idx}`}
                  type="button"
                  className={styles.emojiBtn}
                  data-selected={currentIcon === emoji ? "true" : undefined}
                  data-emoji={emoji}
                  onClick={() => {
                    onSelect(emoji);
                    onClose();
                  }}
                  aria-label={`选择图标 ${emoji}`}
                >
                  {emoji}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
