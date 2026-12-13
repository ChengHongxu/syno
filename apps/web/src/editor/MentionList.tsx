import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { SuggestionProps, SuggestionKeyDownProps } from "@tiptap/suggestion";
import type { MentionItem, MentionItemKind } from "./mentionUtils.ts";
import styles from "./MentionList.module.css";

export type { MentionItem, MentionItemKind };

export interface MentionListHandle {
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
}

interface Props extends SuggestionProps {
  items: MentionItem[];
  command: (item: MentionItem) => void;
}

interface MentionGroup {
  kind: MentionItemKind;
  title: string;
  entries: Array<{ item: MentionItem; index: number }>;
}

const GROUP_ORDER: readonly MentionItemKind[] = ["agent", "human", "page"];

/**
 * 统一 `@` 提及下拉列表（Agent / 成员 / 页面）。
 * 选中索引在整个 items 上连续递增，支持 ↑↓ Enter ESC 跨分组平滑切换。
 */
const MentionList = forwardRef<MentionListHandle, Props>((props, ref) => {
  const [selected, setSelected] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setSelected(0);
  }, [props.items]);

  useEffect(() => {
    itemRefs.current[selected]?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  useImperativeHandle(ref, () => ({
    onKeyDown({ event }: SuggestionKeyDownProps) {
      if (event.isComposing || event.keyCode === 229) return false;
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

  const groups = useMemo<MentionGroup[]>(() => {
    const bucket: Record<MentionItemKind, Array<{ item: MentionItem; index: number }>> = {
      agent: [],
      human: [],
      page: [],
    };
    props.items.forEach((item, index) => {
      const k: MentionItemKind = item.kind ?? "page";
      bucket[k].push({ item, index });
    });
    const labels: Record<MentionItemKind, string> = {
      agent: "Agent",
      human: "成员",
      page: hasQuery ? "页面" : "最近页面",
    };
    return GROUP_ORDER
      .filter((k) => bucket[k].length > 0)
      .map((k) => ({ kind: k, title: labels[k], entries: bucket[k] }));
  }, [props.items, hasQuery]);

  if (!props.items.length) {
    return (
      <div className={styles.list} data-empty="true" data-testid="mention-list-empty">
        <p className={styles.empty}>
          {hasQuery ? "没有匹配的 Agent、成员或页面" : "暂无可提及的对象"}
        </p>
      </div>
    );
  }

  return (
    <div className={styles.list} role="listbox" aria-label="提及 Agent、成员或页面" data-testid="mention-list">
      <div className={styles.scrollBody}>
        {groups.map((group, groupIdx) => (
          <div key={group.kind} className={groupIdx > 0 ? styles.groupDivider : undefined}>
            <div className={styles.groupLabel} data-group={group.kind}>
              {group.title}
            </div>
            {group.entries.map(({ item, index }) => {
              const isAgent = item.kind === "agent";
              const isHuman = item.kind === "human";
              const initial = (item.label || item.handle || "?").slice(0, 1).toUpperCase();
              return (
                <button
                  key={`${item.kind}:${item.id}`}
                  ref={(el) => {
                    itemRefs.current[index] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={index === selected}
                  data-testid={`mention-option-${item.kind}`}
                  className={`${styles.item} ${index === selected ? styles.selected : ""}`}
                  onClick={() => props.command(item)}
                  onMouseEnter={() => setSelected(index)}
                >
                  {isAgent ? (
                    <span className={styles.agentAvatar} aria-hidden="true">AI</span>
                  ) : isHuman ? (
                    <span className={styles.humanAvatar} aria-hidden="true">{initial}</span>
                  ) : (
                    <span className={styles.icon} aria-hidden="true">@</span>
                  )}
                  <span className={styles.title} title={item.label}>{item.label || "未命名页面"}</span>
                  {item.handle && (isAgent || isHuman) && (
                    <span className={styles.handle} title={`@${item.handle}`}>@{item.handle}</span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>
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
