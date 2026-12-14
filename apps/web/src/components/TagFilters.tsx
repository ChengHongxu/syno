import { MAX_TAGS } from "../lib/tags.ts";
import styles from "./TagInput.module.css";

interface Props {
  tags: readonly string[];
  selected: readonly string[];
  onChange: (tags: string[]) => void;
  resetLabel?: string;
  persistentTags?: readonly string[];
  onReset?: () => void;
}

export function TagFilters({ tags, selected, onChange, resetLabel = "清除标签", persistentTags = [], onReset }: Props) {
  const activeTags = new Set([...selected, ...persistentTags]);
  const visible = [...new Set([...tags, ...activeTags])];
  if (!visible.length) return null;
  return (
    <div className={styles.tags} role="group" aria-label="按标签筛选">
      {(resetLabel === "全部" || activeTags.size > 0) && (
        <button type="button" className={styles.filter} aria-pressed={activeTags.size === 0}
          onClick={onReset ?? (() => onChange([]))}>{resetLabel}</button>
      )}
      {visible.map((tag) => {
        const active = selected.includes(tag);
        const persistent = persistentTags.includes(tag);
        return (
          <button key={tag} type="button" className={styles.filter} aria-pressed={active || persistent}
            disabled={persistent || (!active && activeTags.size >= MAX_TAGS)}
            onClick={() => onChange(active ? selected.filter((item) => item !== tag) : [...selected, tag])}>
            #{tag}
          </button>
        );
      })}
    </div>
  );
}
