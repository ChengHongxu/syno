import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import type { SuggestionProps, SuggestionKeyDownProps } from "@tiptap/suggestion";
import type { SlashCommand } from "./SlashMenu.ts";
import styles from "./SlashMenuList.module.css";

interface Props extends SuggestionProps {
  items: SlashCommand[];
}

export interface SlashMenuListHandle {
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
}

const SlashMenuList = forwardRef<SlashMenuListHandle, Props>((props, ref) => {
  const [selected, setSelected] = useState(0);

  // 每次 items 变化，重置选中
  useEffect(() => { setSelected(0); }, [props.items]);

  useImperativeHandle(ref, () => ({
    onKeyDown({ event }: SuggestionKeyDownProps) {
      if (event.key === "ArrowUp") {
        setSelected((s) => (s - 1 + props.items.length) % props.items.length);
        return true;
      }
      if (event.key === "ArrowDown") {
        setSelected((s) => (s + 1) % props.items.length);
        return true;
      }
      if (event.key === "Enter") {
        const item = props.items[selected];
        if (item) {
          props.command(item);
        }
        return true;
      }
      return false;
    },
  }));

  if (!props.items.length) {
    return <div className={styles.list}><p className={styles.empty}>没有匹配的块类型</p></div>;
  }

  return (
    <div className={styles.list} role="listbox" aria-label="块类型">
      {props.items.map((item, i) => (
        <button
          key={item.title}
          role="option"
          aria-selected={i === selected}
          className={`${styles.item} ${i === selected ? styles.selected : ""}`}
          onClick={() => props.command(item)}
          onMouseEnter={() => setSelected(i)}
        >
          <span className={styles.icon} aria-hidden>{item.icon}</span>
          <span className={styles.text}>
            <span className={styles.title}>{item.title}</span>
            <span className={styles.desc}>{item.description}</span>
          </span>
        </button>
      ))}
    </div>
  );
});

SlashMenuList.displayName = "SlashMenuList";
export default SlashMenuList;
