import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import type { SuggestionProps, SuggestionKeyDownProps } from "@tiptap/suggestion";
import { SLASH_GROUP_ORDER, type SlashCommand } from "./SlashMenu.ts";
import { SLASH_ICONS } from "../../components/icons.tsx";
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

  // 分组只是视觉收拢：选中索引仍然是在整个 items 上的连续下标，
  // 否则 ↑↓ 在跨组时得先算「下一组第一项」，多一层容易错的映射。
  // 每项带上它在扁平列表里的位置，渲染时按位置取 selected
  const indexed = props.items.map((item, index) => ({ item, index }));
  const groups = SLASH_GROUP_ORDER
    .map((g) => ({ g, rows: indexed.filter((r) => r.item.group === g) }))
    .filter((row) => row.rows.length > 0);

  return (
    <div className={styles.list} role="listbox" aria-label="块类型">
      {groups.map(({ g, rows }) => (
        <div key={g} className={styles.group} role="group" aria-label={g}>
          <p className={styles.groupLabel}>{g}</p>
          {rows.map(({ item, index: i }) => {
            const Icon = SLASH_ICONS[item.icon];
            return (
              <button
                key={item.title}
                role="option"
                aria-selected={i === selected}
                className={`${styles.item} ${i === selected ? styles.selected : ""}`}
                onClick={() => props.command(item)}
                onMouseEnter={() => setSelected(i)}
              >
                <span className={styles.icon} aria-hidden>
                  <Icon />
                </span>
                <span className={styles.text}>
                  <span className={styles.title}>{item.title}</span>
                  <span className={styles.desc}>{item.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
});

SlashMenuList.displayName = "SlashMenuList";
export default SlashMenuList;
