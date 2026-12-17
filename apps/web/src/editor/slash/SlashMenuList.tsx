import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { SuggestionProps, SuggestionKeyDownProps } from "@tiptap/suggestion";
import { SLASH_GROUP_ORDER, type SlashCommand } from "./SlashMenu.ts";
import { SLASH_ICONS } from "./slashIcons.tsx";
import styles from "./SlashMenuList.module.css";

type Props = SuggestionProps<SlashCommand>;

export interface SlashMenuListHandle {
  onKeyDown: (key: SuggestionKeyDownProps, latest: Props) => boolean;
}

const SlashMenuList = forwardRef<SlashMenuListHandle, Props>((props, ref) => {
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  // 每次 items 变化，重置选中
  useEffect(() => { setSelected(0); }, [props.items]);

  // 键盘移动高亮时把当前项滚进可视区；06 的菜单是固定高度滚动区
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  useImperativeHandle(ref, () => ({
    onKeyDown({ event }, latest) {
      if (event.key === "Enter") {
        const item = latest.items[props.query === latest.query ? selected : 0] ?? latest.items[0];
        if (!item) return false;
        latest.command(item);
        return true;
      }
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
      return false;
    },
  }));

  if (!props.items.length) {
    // 06：无结果时浮层缩到 40px 高
    return <div className={styles.list} data-empty="true"><p className={styles.empty}>{props.loading ? "正在加载命令…" : "没有匹配的命令"}</p></div>;
  }

  // 分组只是视觉收拢：选中索引仍然是在整个 items 上的连续下标，
  // 否则 ↑↓ 在跨组时得先算「下一组第一项」，多一层容易错的映射。
  // 每项带上它在扁平列表里的位置，渲染时按位置取 selected
  const indexed = props.items.map((item, index) => ({ item, index }));
  const groups = SLASH_GROUP_ORDER
    .map((g) => ({ g, rows: indexed.filter((r) => r.item.group === g) }))
    .filter((row) => row.rows.length > 0);

  return (
    <div ref={listRef} className={styles.list} role="listbox" aria-label="插入命令">
      {groups.map(({ g, rows }) => (
        <div key={g} className={styles.group} role="group" aria-label={g}>
          <p className={styles.groupLabel}>{g}</p>
          {rows.map(({ item, index: i }) => {
            const Icon = SLASH_ICONS[item.icon];
            return (
              <button
                key={item.id ?? item.title}
                role="option"
                data-index={i}
                aria-selected={i === selected}
                className={`${styles.item} ${i === selected ? styles.selected : ""}`}
                onClick={() => props.command(item)}
                onMouseEnter={() => setSelected(i)}
              >
                <span className={styles.icon} aria-hidden>
                  {/* 06：斜杠菜单图标 20px */}
                  <Icon size={20} />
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
