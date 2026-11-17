import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import type { SuggestionProps, SuggestionKeyDownProps } from "@tiptap/suggestion";
import styles from "./MentionList.module.css";

export interface MentionItem {
  id: string;
  /** Must be named `label` — Mention node stores attrs.label for display */
  label: string;
}

export interface MentionListHandle {
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
}

interface Props extends SuggestionProps {
  items: MentionItem[];
  command: (item: MentionItem) => void;
}

/**
 * @ 提及下拉列表。
 * 沿用 SlashMenuList 的模式：选中索引在整个 items 上的连续下标，
 * 键盘 ↑↓ Enter ESC 由 forwardRef 暴露给 suggestion render 生命周期。
 */
const MentionList = forwardRef<MentionListHandle, Props>((props, ref) => {
  const [selected, setSelected] = useState(0);

  // 每次 items 变化重置选中
  useEffect(() => { setSelected(0); }, [props.items]);

  useImperativeHandle(ref, () => ({
    onKeyDown({ event }: SuggestionKeyDownProps) {
      if (event.key === "ArrowUp") {
        if (!props.items.length) return true;
        setSelected((s) => (s - 1 + props.items.length) % props.items.length);
        return true;
      }
      if (event.key === "ArrowDown") {
        if (!props.items.length) return true;
        setSelected((s) => (s + 1) % props.items.length);
        return true;
      }
      if (event.key === "Enter") {
        const item = props.items[selected];
        if (item) {
          props.command(item);
          return true;
        }
        return false;
      }
      return false;
    },
  }));

  const hasQuery = Boolean(props.query?.trim());

  if (!props.items.length) {
    return (
      <div className={styles.list} data-empty="true">
        <p className={styles.empty}>{hasQuery ? "没有匹配的页面" : "暂无可提及的页面"}</p>
      </div>
    );
  }

  return (
    <div className={styles.list} role="listbox" aria-label="提及页面">
      <div className={styles.groupLabel}>{hasQuery ? "匹配页面" : "最近页面"}</div>
      {props.items.map((item, i) => (
        <button
          key={item.id}
          role="option"
          aria-selected={i === selected}
          className={`${styles.item} ${i === selected ? styles.selected : ""}`}
          onClick={() => props.command(item)}
          onMouseEnter={() => setSelected(i)}
        >
          <span className={styles.icon} aria-hidden>@</span>
          <span className={styles.title}>{item.label || "未命名页面"}</span>
        </button>
      ))}
      <div className={styles.footer}>
        <span>↑↓ 选择</span>
        <span>↵ 插入</span>
        <span>esc 取消</span>
      </div>
    </div>
  );
});

MentionList.displayName = "MentionList";
export default MentionList;
