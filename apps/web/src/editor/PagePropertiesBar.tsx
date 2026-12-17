import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Checkbox } from "@syno/ui";
import { TagInput } from "../components/TagInput.tsx";
import { MAX_TAGS, normalizeTag, normalizeTags } from "../lib/tags.ts";
import styles from "./PagePropertiesBar.module.css";

export type PagePropType = "text" | "tags" | "number" | "date" | "checkbox";

const PROP_TYPE_LABELS: Record<PagePropType, string> = {
  text: "文本",
  tags: "标签列表",
  number: "数字",
  date: "日期",
  checkbox: "复选框",
};

/** 属于系统内部元信息的键名，不在一等属性栏中暴露 */
export const INTERNAL_NODE_PROP_KEYS: ReadonlySet<string> = new Set([
  "journalDate", "journalFolder", "journalPeriod", "synoTaskBoard",
  "tags",
  "pageStyle",
  "icon",
  "cover",
  "favorite",
  "savedViews",
  "schema",
  "templates",
  "views",
  "viewConfig",
  "sortOrder",
  "sourcePath",
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:$|[T\s])/;

function inferPropType(value: unknown): PagePropType {
  if (typeof value === "boolean") return "checkbox";
  if (typeof value === "number") return "number";
  if (Array.isArray(value)) return "tags";
  if (typeof value === "string" && ISO_DATE_RE.test(value.trim())) return "date";
  return "text";
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : String(item ?? "").trim()))
    .filter(Boolean);
}

function toDisplayString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatPreviewValue(value: unknown, kind: PagePropType): string {
  if (kind === "checkbox") return value ? "是" : "否";
  if (kind === "tags") {
    const list = toStringList(value);
    return list.length > 0 ? list.slice(0, 2).join(", ") : "空";
  }
  const str = toDisplayString(value).trim();
  return str || "空";
}

export function isTagPropertyKey(key: string): boolean {
  return ["tag", "tags", "标签"].includes(key.trim().toLowerCase());
}

function isTagValue(value: unknown): value is string | string[] {
  return typeof value === "string" || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

export function mergePageTags(current: readonly string[], input: unknown, legacy = false) {
  if (!isTagValue(input)) return null;
  const values = (typeof input === "string" ? input.split(/[,，]/) : input).map((part) => part.trim()).filter(Boolean);
  const additions = values.map(normalizeTag);
  const tags = [...new Set([...current, ...additions])];
  if (additions.includes("") || tags.length > MAX_TAGS) return null;
  return { tags: tags.length ? tags : null, ...(legacy ? { tag: null } : {}) };
}

export interface PagePropertiesBarProps {
  token: string;
  spaceDefaultTags?: string[];
  props: Record<string, unknown> | undefined;
  readOnly?: boolean;
  onUpdateProps: (patch: Record<string, unknown>) => void | Promise<void>;
}

interface PropertyRowEditorProps {
  propKey: string;
  value: unknown;
  kind: PagePropType;
  readOnly: boolean;
  onCommit: (nextValue: unknown) => void;
  onDelete: () => void;
  onMerge?: (value: unknown) => void;
}

export function PropertyRowEditor({
  propKey,
  value,
  kind: propType,
  readOnly,
  onCommit,
  onDelete,
  onMerge,
}: PropertyRowEditorProps) {
  const preserveLegacyValue = propKey === "tag" && !isTagValue(value);
  const kind = preserveLegacyValue ? "text" : propType;
  const [draft, setDraft] = useState(() =>
    kind === "date" ? toDisplayString(value).slice(0, 10) : toDisplayString(value),
  );

  useEffect(() => {
    setDraft(kind === "date" ? toDisplayString(value).slice(0, 10) : toDisplayString(value));
  }, [value, kind]);

  const commitTextOrNumber = () => {
    if (readOnly || preserveLegacyValue) return;
    if (kind === "number") {
      const trimmed = draft.trim();
      if (!trimmed) {
        onCommit(0);
        return;
      }
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed !== value) {
        onCommit(parsed);
      }
      return;
    }
    if (draft !== toDisplayString(value)) {
      onCommit(draft);
    }
  };

  return (
    <div className={styles.row} data-testid={`page-prop-row-${propKey}`}>
      <div className={styles.keyCell}>
        <span className={styles.keyName} title={propKey}>
          {propKey}
        </span>
        <span className={styles.typeTag}>{PROP_TYPE_LABELS[kind]}</span>
      </div>

      <div className={styles.valueCell}>
        {kind === "checkbox" ? (
          <label className={styles.checkboxLabel}>
            <Checkbox
              aria-label={propKey}
              checked={Boolean(value)}
              disabled={readOnly}
              onChange={(e) => onCommit(e.target.checked)}
            />
            <span>{value ? "已勾选" : "未勾选"}</span>
          </label>
        ) : kind === "tags" ? (
          <TagInput value={toStringList(value)} onChange={onCommit} readOnly={readOnly}
            label={`为 ${propKey} 添加标签`} placeholder="+ 添加标签" />
        ) : kind === "date" ? (
          <input
            type="date"
            className={styles.inlineInput}
            value={draft}
            disabled={readOnly}
            onChange={(e) => {
              const next = e.target.value;
              setDraft(next);
              onCommit(next);
            }}
            aria-label={propKey}
          />
        ) : kind === "number" ? (
          <input
            type="number"
            className={styles.inlineInput}
            value={draft}
            disabled={readOnly}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitTextOrNumber}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
            aria-label={propKey}
          />
        ) : (
          <input
            type="text"
            className={styles.inlineInput}
            value={draft}
            disabled={readOnly}
            readOnly={preserveLegacyValue}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitTextOrNumber}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
            placeholder="输入属性值…"
            aria-label={propKey}
          />
        )}
      </div>

      {!readOnly && (
        <div className={styles.rowActions}>
          {propKey === "tag" && !preserveLegacyValue && onMerge && (
            <button type="button" className={styles.mergeBtn} onClick={() => onMerge(value)}>归并到标签</button>
          )}
          <button type="button" className={styles.deleteBtn} onClick={onDelete} aria-label={`删除属性 ${propKey}`}>
            删除
          </button>
        </div>
      )}
    </div>
  );
}

export function isPagePropertiesBarEmpty(propertyCount: number, tagCount: number, adding: boolean): boolean {
  return propertyCount === 0 && tagCount === 0 && !adding;
}

export function PageTagProperty({ expanded, children }: { expanded: boolean; children: ReactNode }) {
  return expanded ? (
    <div className={styles.row} data-testid="page-prop-row-tags">
      <div className={styles.keyCell}>
        <span className={styles.keyName}>标签</span>
        <span className={styles.typeTag}>内置</span>
      </div>
      <div className={`${styles.valueCell} ${styles.tagRow}`}>{children}</div>
    </div>
  ) : <div className={styles.tagRow}>{children}</div>;
}

export default function PagePropertiesBar({
  props, token, spaceDefaultTags,
  readOnly = false,
  onUpdateProps,
}: PagePropertiesBarProps) {
  const entries = useMemo(() => {
    if (!props) return [] as Array<{ key: string; value: unknown; kind: PagePropType }>;
    return Object.entries(props)
      .filter(([key, val]) => !INTERNAL_NODE_PROP_KEYS.has(key) && val !== null && val !== undefined)
      .sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
      .map(([key, value]) => ({
        key,
        value,
        kind: key === "tag" && !isTagValue(value) ? "text" : inferPropType(value),
      }));
  }, [props]);

  const [expanded, setExpanded] = useState(false);
  const [adding, setAdding] = useState(false);
  const [savingTags, setSavingTags] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newType, setNewType] = useState<PagePropType>("text");
  const [newValue, setNewValue] = useState("");
  const [newChecked, setNewChecked] = useState(false);
  const [formError, setFormError] = useState("");
  const [tagError, setTagError] = useState("");
  const tags = normalizeTags(props?.tags);
  const builtin = isTagPropertyKey(newKey);
  const fieldType = builtin ? "tags" : newType;
  const showRows = expanded && entries.length > 0;

  const addButtonRef = useRef<HTMLButtonElement>(null);

  const resetAddForm = () => {
    setNewKey("");
    setNewType("text");
    setNewValue("");
    setNewChecked(false);
    setFormError("");
    setAdding(false);
    addButtonRef.current?.focus();
  };

  const handleAddSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const key = newKey.trim();
    if (!key) {
      setFormError("请输入属性名");
      return;
    }
    if (builtin) {
      const patch = mergePageTags(tags, newValue);
      if (!patch) {
        setFormError("每个标签须包含 1–64 个有效字符，最多添加 50 个标签");
        return;
      }
      void updateTags(patch);
      setExpanded(true);
      resetAddForm();
      return;
    }
    if (INTERNAL_NODE_PROP_KEYS.has(key)) {
      setFormError(`「${key}」为系统保留键名，请换用其他属性名`);
      return;
    }
    if (key.length > 64) {
      setFormError("属性名不能超过 64 个字符");
      return;
    }

    let typedValue: unknown;
    switch (newType) {
      case "checkbox":
        typedValue = newChecked;
        break;
      case "number": {
        const parsed = newValue.trim() ? Number(newValue.trim()) : 0;
        if (!Number.isFinite(parsed)) {
          setFormError("请输入合法数字");
          return;
        }
        typedValue = parsed;
        break;
      }
      case "tags":
        typedValue = newValue
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "date":
        typedValue = newValue.trim() || new Date().toISOString().slice(0, 10);
        break;
      default:
        typedValue = newValue;
        break;
    }

    onUpdateProps({ [key]: typedValue });
    setExpanded(true);
    resetAddForm();
  };

  async function updateTags(patch: Record<string, unknown>) {
    setSavingTags(true);
    setTagError("");
    try {
      await onUpdateProps(patch);
    } catch {
      setTagError("无法保存页面标签，请重试。");
    } finally {
      setSavingTags(false);
    }
  }

  function mergeLegacy(value: unknown) {
    const patch = mergePageTags(tags, value, true);
    if (patch) void updateTags(patch);
    else setTagError("无法归并旧标签。请检查标签格式和 50 个标签的上限。");
  }

  const tagCount = tags.length + (spaceDefaultTags?.length ?? 0);
  const empty = isPagePropertiesBarEmpty(entries.length, tagCount, adding && !readOnly);
  if (empty && readOnly) return null;

  const tagInput = (!readOnly || tagCount > 0 || showRows) && (
    <TagInput token={token} value={tags} inheritedTags={spaceDefaultTags} readOnly={readOnly} busy={savingTags}
      label={readOnly ? "标签" : "添加标签"} placeholder="+ 添加标签"
      onChange={(next) => void updateTags({ tags: next.length ? next : null })} />
  );

  const addFormNode = adding && !readOnly && (
    <form
      className={styles.addForm}
      onSubmit={handleAddSubmit}
      data-testid="page-props-add-form"
    >
      <input
        type="text"
        className={styles.formInput}
        value={newKey}
        onChange={(e) => {
          setNewKey(e.target.value);
          if (formError) setFormError("");
        }}
        placeholder="属性名（如 状态 / 负责人）"
        aria-label="属性名"
        autoFocus
      />
      <select
        className={styles.formSelect}
        value={fieldType}
        disabled={builtin}
        onChange={(e) => setNewType(e.target.value as PagePropType)}
        aria-label="属性类型"
      >
        {(Object.keys(PROP_TYPE_LABELS) as PagePropType[]).map((t) => (
          <option key={t} value={t}>
            {PROP_TYPE_LABELS[t]}
          </option>
        ))}
      </select>
      {fieldType === "checkbox" ? (
        <label className={styles.checkboxLabel}>
          <Checkbox
            checked={newChecked}
            onChange={(e) => setNewChecked(e.target.checked)}
          />
          <span>默认勾选</span>
        </label>
      ) : fieldType === "date" ? (
        <input
          type="date"
          className={styles.formInput}
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          aria-label="日期值"
        />
      ) : fieldType === "number" ? (
        <input
          type="number"
          className={styles.formInput}
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          placeholder="数值"
          aria-label="数值"
        />
      ) : (
        <input
          type="text"
          className={styles.formInput}
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          placeholder={fieldType === "tags" ? "逗号分隔标签，如 设计, 架构" : "属性值"}
          aria-label="属性值"
        />
      )}
      <button type="submit" className={styles.primaryBtn} disabled={builtin && savingTags}>
        添加
      </button>
      <button type="button" className={styles.ghostBtn} onClick={resetAddForm}>
        取消
      </button>
      {builtin && <div className={styles.formHint}>将归入页面内置「标签」属性</div>}
      {formError && <div className={styles.errorText} role="alert">{formError}</div>}
    </form>
  );

  return (
    <section
      className={styles.bar}
      aria-label="页面属性"
      data-testid="page-properties-bar"
      data-properties-empty={empty ? "true" : undefined}
      data-properties-adding={adding && !readOnly ? "true" : undefined}
    >
      <div className={styles.summary}>
        {entries.length > 0 && (
          <button
            type="button"
            className={styles.toggleBtn}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <span className={styles.chevron} aria-hidden>▸</span>
            <span>页面属性</span>
            <span className={styles.countBadge}>{entries.length}</span>
            {!expanded && (
              <span className={styles.previewPills}>
                {entries.slice(0, 3).map((entry) => (
                  <span key={entry.key} className={styles.previewPill}>
                    {entry.key}: {formatPreviewValue(entry.value, entry.kind)}
                  </span>
                ))}
              </span>
            )}
          </button>
        )}
        {!showRows && tagInput && <PageTagProperty expanded={false}>{tagInput}</PageTagProperty>}
        {!readOnly && (
          <button
            type="button"
            ref={addButtonRef}
            className={styles.addChip}
            data-testid="page-props-add-chip"
            aria-label="添加属性"
            aria-expanded={adding}
            title="添加属性"
            onClick={() => adding ? resetAddForm() : setAdding(true)}
          >
            {empty ? "+ 添加属性" : "+"}
          </button>
        )}
      </div>
      {showRows && (
        <div className={styles.rows}>
          <PageTagProperty expanded>{tagInput}</PageTagProperty>
          {entries.map((entry) => (
            <PropertyRowEditor
              key={entry.key}
              propKey={entry.key}
              value={entry.value}
              kind={entry.kind}
              readOnly={readOnly}
              onCommit={(next) => onUpdateProps({ [entry.key]: next })}
              onDelete={() => onUpdateProps({ [entry.key]: null })}
              onMerge={savingTags ? undefined : mergeLegacy}
            />
          ))}
        </div>
      )}
      {tagError && <div className={styles.errorText} role="alert">{tagError}</div>}
      {addFormNode}
    </section>
  );
}
