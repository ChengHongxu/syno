import { useEffect, useRef, useState } from "react";
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { FileCell } from "./FileCell.tsx";
import { DateValue, FormulaCellValue, OptionValue, formatDate } from "./PropertyCells.tsx";
import { RelationPicker } from "./RelationPicker.tsx";
import type { Field } from "./RecordPeek.tsx";
import { UrlOpen } from "./UrlOpen.tsx";
import { isSystemField, type NormalizedOption } from "./optionUtils.ts";
import styles from "./RecordControls.module.css";

/** 面板与整页记录共用的字段控件：选择类立即保存，文本类失焦保存；空值显示「空白」 */
export function PeekControl({
  field,
  value,
  formulaError,
  relationTitles,
  onUpdateOptions,
  token,
  onSave,
  onError,
}: {
  field: Field;
  value: unknown;
  formulaError?: string;
  relationTitles?: Record<string, string>;
  onUpdateOptions?: (next: NormalizedOption[]) => Promise<void> | void;
  token: string;
  onSave: (v: unknown) => unknown;
  onError: (msg: string | null) => void;
}) {
  const options = field.options ?? [];

  if (field.type === "checkbox") {
    return (
      <input
        type="checkbox"
        className={styles.peekCheck}
        checked={value === true}
        onChange={(e) => void onSave(e.target.checked)}
        aria-label={field.name}
      />
    );
  }

  if (field.type === "status") {
    return (
      <OptionValue
        label={field.name}
        options={options}
        selected={typeof value === "string" && value !== "" ? [value] : []}
        multi={false}
        isStatus
        placeholder="空白"
        onChange={(next) => onSave(next[0] ?? null)}
        onUpdateOptions={onUpdateOptions}
      />
    );
  }

  if (field.type === "select") {
    return (
      <OptionValue
        label={field.name}
        options={options}
        selected={typeof value === "string" && value !== "" ? [value] : []}
        multi={false}
        placeholder="空白"
        onChange={(next) => onSave(next[0] ?? null)}
        onUpdateOptions={onUpdateOptions}
      />
    );
  }

  if (field.type === "multiSelect") {
    return (
      <OptionValue
        label={field.name}
        options={options}
        selected={Array.isArray(value) ? value.map(String) : []}
        multi
        placeholder="空白"
        onChange={(next) => onSave(next)}
        onUpdateOptions={onUpdateOptions}
      />
    );
  }

  if (field.type === "date") {
    return <DateValue value={value} label={field.name} placeholder="空白" onSave={(v) => onSave(v ?? null)} />;
  }

  if (field.type === "file") {
    return (
      <FileCell
        value={value}
        token={token}
        label={field.name}
        onChange={(ids) => onSave(ids.length > 0 ? ids : null)}
        onError={onError}
      />
    );
  }

  if (field.type === "formula" || field.type === "rollup") {
    return (
      <FormulaCellValue
        value={value}
        error={formulaError}
        label={field.name}
        emptyText="空白"
        className={styles.peekFormula}
      />
    );
  }

  if (isSystemField(field.type)) {
    const formatted =
      field.type === "createdTime" || field.type === "lastEditedTime"
        ? formatDate(value)
        : value === null || value === undefined
          ? ""
          : String(value);
    return (
      <span className={styles.peekFormula} data-empty={!formatted || undefined} aria-label={field.name}>
        {formatted || "空白"}
      </span>
    );
  }

  if (field.type === "relation") {
    return (
      <RelationPicker
        label={field.name}
        targetCollectionId={field.relationTarget}
        value={value}
        relationTitles={relationTitles}
        placeholder="空白"
        token={token}
        onChange={(next) => onSave(next)}
      />
    );
  }

  const text = (
    <PeekText
      initial={value === undefined || value === null ? "" : String(value)}
      type={field.type === "number" ? "number" : field.type === "url" ? "url" : "text"}
      label={field.name}
      onCommit={(v) => onSave(field.type === "number" ? (v === "" ? null : Number(v)) : v)}
    />
  );
  if (field.type !== "url") return text;
  return (
    <div className={styles.urlRow}>
      {text}
      <UrlOpen value={value} />
    </div>
  );
}

export function PeekTitle({
  initial,
  label,
  onCommit,
  className,
}: {
  initial: string;
  label: string;
  onCommit: (v: string) => Promise<boolean>;
  className?: string;
}) {
  const [value, setValue] = useState(initial);
  const committedRef = useRef(initial);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (document.activeElement === inputRef.current) return;
    setValue(initial);
    committedRef.current = initial;
  }, [initial]);

  async function commit() {
    const normalized = value.trim();
    if (normalized === committedRef.current.trim()) {
      if (value !== normalized) setValue(normalized);
      return;
    }
    const previous = committedRef.current;
    committedRef.current = normalized;
    if (!(await onCommit(normalized))) {
      committedRef.current = previous;
      setValue(previous);
    } else if (value !== normalized) {
      setValue(normalized);
    }
  }

  return (
    <input
      ref={inputRef}
      type="text"
      className={className ? `${styles.peekTitle} ${className}` : styles.peekTitle}
      data-peek-title="true"
      value={value}
      placeholder={UNTITLED_PAGE_LABEL}
      aria-label={label}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function PeekText({
  initial,
  type,
  label,
  onCommit,
}: {
  initial: string;
  type: "text" | "number" | "url";
  label: string;
  onCommit: (v: string) => unknown;
}) {
  const [value, setValue] = useState(initial);
  const committedRef = useRef(initial);
  useEffect(() => {
    if (document.activeElement?.getAttribute("data-peek") === label) return;
    setValue(initial);
    committedRef.current = initial;
  }, [initial, label]);

  async function commit() {
    if (value === committedRef.current) return;
    const previous = committedRef.current;
    committedRef.current = value;
    if ((await onCommit(value)) === false) {
      committedRef.current = previous;
      setValue(previous);
    }
  }

  return (
    <input
      className={styles.peekInput}
      data-peek={label}
      type={type}
      value={value}
      placeholder="空白"
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          (e.target as HTMLInputElement).blur();
        }
      }}
      aria-label={label}
    />
  );
}
