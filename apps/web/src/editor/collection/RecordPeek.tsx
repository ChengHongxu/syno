import { useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import { FileCell } from "./FileCell.tsx";
import styles from "./RecordPeek.module.css";
import { ExternalLinkIcon, XIcon } from "../../components/icons.tsx";

export type FieldType = "text" | "number" | "select" | "multiSelect" | "date" | "person" | "checkbox" | "url" | "formula" | "relation" | "file";

export interface Field {
  id: string;
  name: string;
  type: FieldType;
  options?: string[];
  formula?: string;
  relationTarget?: string;
  hidden?: boolean;
}

export interface RecordRow {
  id: string;
  collectionId: string;
  title: string;
  props: Record<string, unknown>;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

/** 卡片上的字段摘要：单选/多选渲染成标签，日期渲染成文字 */
export function CardBadge({ field, value }: { field: Field; value: unknown }) {
  if (value === undefined || value === null || value === "") return null;
  if (field.type === "date" && typeof value === "string") {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return <span className={styles.cardDate}>{d.toLocaleDateString()}</span>;
  }
  const items = Array.isArray(value) ? value.map(String) : [String(value)];
  if (items.length === 0) return null;
  return (
    <>
      {items.map((item) => (
        <span key={item} className={styles.tag} data-tone={toneOf(field, item)}>{item}</span>
      ))}
    </>
  );
}

/**
 * 选项的色调。字段没存颜色，按选项在字段里的位置轮换三个 token 色，
 * 同一个选项在看板和弹窗里颜色一致。
 */
export function toneOf(field: Field, option: string): string {
  const tones = ["agent", "warn", "ok"];
  const idx = (field.options ?? []).indexOf(option);
  return tones[(idx < 0 ? 0 : idx) % tones.length] ?? "agent";
}

/**
 * 卡片详情弹窗（record peek）。
 * 每个字段即时保存：选择类点了就写，文本类失焦时写。
 * 保存失败把错误交给外层顶栏提示，输入内容留在弹窗里可以重试。
 */
export function RecordPeek({
  record,
  fields,
  token,
  onSaved,
  onError,
  onClose,
}: {
  record: RecordRow | null;
  fields: Field[];
  token: string;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!record) return null;

  /** 返回是否保存成功；失败时文本框会退回上次保存的值 */
  async function save(fieldId: string, value: unknown): Promise<boolean> {
    if (!record) return false;
    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.update",
        { recordId: record.id, values: { [fieldId]: value } },
        token,
      );
      onSaved(data.record);
      return true;
    } catch (err) {
      onError(err instanceof Error ? err.message : "保存失败");
      return false;
    }
  }

  return (
    <div
      className={styles.overlay}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-label={record.title || "无标题"}
    >
      <div className={styles.peek}>
        <div className={styles.peekHeader}>
          <h2 className={styles.peekTitle}>{record.title || "无标题"}</h2>
          <button className={styles.peekClose} onClick={onClose} aria-label="关闭" type="button"><XIcon size={20} /></button>
        </div>
        <div className={styles.peekBody}>
          {fields.map((field) => (
            <div key={field.id} className={styles.peekField}>
              <label className={styles.peekLabel}>{field.name}</label>
              <PeekControl
                field={field}
                value={record.props[field.id]}
                token={token}
                onSave={(v) => save(field.id, v)}
                onError={onError}
              />
            </div>
          ))}
        </div>
        <div className={styles.peekFooter}>
          更新于 {new Date(record.updatedAt).toLocaleString()}
        </div>
      </div>
    </div>
  );
}

/** 弹窗里的字段控件：选择类立即保存，文本类失焦保存 */
function PeekControl({
  field,
  value,
  token,
  onSave,
  onError,
}: {
  field: Field;
  value: unknown;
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

  if (field.type === "select") {
    return (
      <select
        className={styles.peekInput}
        value={typeof value === "string" ? value : ""}
        onChange={(e) => void onSave(e.target.value === "" ? null : e.target.value)}
        aria-label={field.name}
      >
        <option value="">—</option>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }

  if (field.type === "multiSelect") {
    const selected = Array.isArray(value) ? value.map(String) : [];
    return (
      <div className={styles.peekChips} role="group" aria-label={field.name}>
        {options.map((o) => {
          const on = selected.includes(o);
          return (
            <button
              key={o}
              type="button"
              className={styles.peekChip}
              data-on={String(on)}
              aria-pressed={on}
              onClick={() => void onSave(on ? selected.filter((v) => v !== o) : [...selected, o])}
            >
              {o}
            </button>
          );
        })}
      </div>
    );
  }

  if (field.type === "date") {
    return (
      <input
        type="date"
        className={styles.peekInput}
        defaultValue={toDateInput(value)}
        onChange={(e) => void onSave(e.target.value || null)}
        aria-label={field.name}
      />
    );
  }

  if (field.type === "file") {
    // 文件字段：上传 / 下载 / 移除，保存的是 id 数组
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

  if (field.type === "formula") {
    // 计算字段只读：显示服务端返回的计算结果
    const display = value === null || value === undefined ? "—" : String(value);
    return <span className={styles.peekFormula} aria-label={field.name}>{display}</span>;
  }

  if (field.type === "relation") {
    // 关联字段：显示 / 编辑关联记录 id（后续版本替换成搜索下拉）
    return (
      <PeekText
        initial={typeof value === "string" ? value : ""}
        type="text"
        label={field.name}
        onCommit={(v) => onSave(v === "" ? null : v)}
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
  // 外部回包更新时同步，但正在输入时不打断
  useEffect(() => {
    if (document.activeElement?.getAttribute("data-peek") === label) return;
    setValue(initial);
    committedRef.current = initial;
  }, [initial, label]);

  async function commit() {
    if (value === committedRef.current) return;
    const previous = committedRef.current;
    committedRef.current = value;
    // 服务端拒绝时（如不合法的链接）退回上次保存的值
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

/** 合法的 http(s) 链接返回规范化后的地址，否则 null */
export function safeHref(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** 链接字段旁的打开按钮：新窗口打开，图标用网站自己的 favicon，加载失败时换成箭头 */
export function UrlOpen({ value }: { value: unknown }) {
  const href = safeHref(value);
  const [iconFailed, setIconFailed] = useState(false);
  useEffect(() => setIconFailed(false), [href]);
  if (!href) return null;
  const { hostname, origin } = new URL(href);
  return (
    <a
      className={styles.urlOpen}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={`在新窗口打开 ${hostname}`}
      aria-label={`在新窗口打开 ${hostname}`}
    >
      {iconFailed ? (
        <ExternalLinkIcon size={16} />
      ) : (
        <img
          src={`${origin}/favicon.ico`}
          alt=""
          width={14}
          height={14}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setIconFailed(true)}
        />
      )}
    </a>
  );
}

/** ISO 日期 → <input type="date"> 需要的 YYYY-MM-DD（按本地时区） */
function toDateInput(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
