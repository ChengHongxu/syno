import { StatusPill, Tag, formatDate } from "./PropertyCells.tsx";
import type { Field } from "./RecordPeek.tsx";
import { getOptionColor, normalizeRelationArray, recordDisplayTitle } from "./optionUtils.ts";
import styles from "./CardBadge.module.css";

/** 卡片上的字段摘要：单选/多选渲染成标签，日期渲染成文字，关联渲染标题 */
export function CardBadge({
  field,
  value,
  relationTitles,
}: {
  field: Field;
  value: unknown;
  relationTitles?: Record<string, string>;
}) {
  if (value === undefined || value === null || value === "") return null;
  if (field.type === "date" || field.type === "createdTime" || field.type === "lastEditedTime") {
    const text = formatDate(value);
    return text ? <span className={styles.cardDate}>{text}</span> : null;
  }
  if (field.type === "relation") {
    const ids = normalizeRelationArray(value);
    if (ids.length === 0) return null;
    return (
      <>
        {ids.map((id) => (
          <Tag key={id} color="gray">
            ↗ {relationTitles?.[id] === undefined ? id.slice(-8) : recordDisplayTitle({ title: relationTitles[id] })}
          </Tag>
        ))}
      </>
    );
  }
  if (field.type === "status") {
    const label = String(value);
    return <StatusPill color={getOptionColor(field.options, label, true)} size="sm">{label}</StatusPill>;
  }
  const items = Array.isArray(value) ? value.map(String) : [String(value)];
  if (items.length === 0) return null;
  return (
    <>
      {items.map((item) => (
        <Tag key={item} color={getOptionColor(field.options, item)} variant={field.type === "multiSelect" ? "multi" : "select"}>
          {item}
        </Tag>
      ))}
    </>
  );
}
