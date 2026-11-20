import { useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import { exportMarkdown, saveNodeMarkdown } from "../../lib/doc-io.ts";
import { FileCell } from "./FileCell.tsx";
import { RelationPicker, normalizeRelationArray } from "./RelationPicker.tsx";
import styles from "./RecordPeek.module.css";
import { ExternalLinkIcon } from "../../components/icons.tsx";
import { DateValue, OptionValue, StatusPill, TypeIcon, formatDate, tagColor } from "./PropertyCells.tsx";
import {
  getOptionColor,
  getPrimaryFieldId,
  type FieldType,
  type NormalizedOption,
  type OptionItem,
} from "./optionUtils.ts";

export type RollupFn = "count" | "sum" | "avg" | "min" | "max" | "values" | "checked";
export type { FieldType, OptionItem };

export interface Field {
  id: string;
  name: string;
  type: FieldType;
  options?: OptionItem[];
  formula?: string;
  relationTarget?: string;
  rollupRelation?: string;
  rollupTargetField?: string;
  rollupFn?: RollupFn;
  hidden?: boolean;
  sensitive?: boolean;
  primary?: boolean;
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
  if (field.type === "date") {
    const text = formatDate(value);
    return text ? <span className={styles.cardDate}>{text}</span> : null;
  }
  if (field.type === "relation") {
    const ids = normalizeRelationArray(value);
    if (ids.length === 0) return null;
    return (
      <>
        {ids.map((id) => (
          <span key={id} className={styles.tag} data-tone="gray">
            ↗ {relationTitles?.[id] ?? id.slice(-8)}
          </span>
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
        <span key={item} className={styles.tag} data-tone={toneOf(field, item)}>{item}</span>
      ))}
    </>
  );
}

/**
 * 选项的色调：和表格、peek 用同一套 10 色映射（N4 鲜明色板 + 持久化自定义色）。
 */
export function toneOf(field: Field, option: string): string {
  return tagColor(field.options, option, field.type === "status");
}

/**
 * 侧边 peek（D-25，拍板#4 / 10 实测）：贴右缘、宽为视口一半、满高、无遮罩，
 * 左侧表格保持可见可操作。每个字段即时保存：选择类点了就写，文本类失焦时写。
 * 保存失败把错误交给外层顶栏提示，输入内容留在面板里可以重试。
 *
 * 和右侧 320 宽审计面板的互斥要改 Shell 的状态，本轮不在 C4a 范围，见 REQUESTS.md。
 */
export function RecordPeek({
  record,
  fields,
  relationTitles,
  onRelationTitles,
  onUpdateFieldOptions,
  token,
  onSaved,
  onError,
  onClose,
  onPrev,
  onNext,
}: {
  record: RecordRow | null;
  fields: Field[];
  relationTitles?: Record<string, string>;
  onRelationTitles?: (extra: Record<string, string>) => void;
  onUpdateFieldOptions?: (fieldId: string, next: NormalizedOption[]) => Promise<void> | void;
  token: string;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
  onClose: () => void;
  /** 上一条 / 下一条（D-26）；不传则按钮禁用 */
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const peekRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // 关闭前先让面板内正在编辑的输入框失焦，触发即时保存，避免丢字
        const active = document.activeElement;
        if (active instanceof HTMLElement && peekRef.current?.contains(active)) {
          active.blur();
        }
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // 打开时把焦点交给面板，键盘用户不用从页面顶部 Tab 过来
  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  if (!record) return null;

  // 主标题字段直接绑定顶部大标题，下方属性表不再重复展示
  const primaryId = getPrimaryFieldId(fields);
  const titleField = fields.find((f) => f.id === primaryId && f.type === "text") ?? fields.find((f) => f.type === "text") ?? null;
  const propFields = fields.filter((f) => !f.hidden && f.id !== titleField?.id);
  const initialTitle = titleField
    ? (typeof record.props[titleField.id] === "string" && record.props[titleField.id] !== ""
        ? String(record.props[titleField.id])
        : record.title === "未命名记录" ? "" : record.title)
    : (record.title === "未命名记录" ? "" : record.title);

  /** 返回是否保存成功；失败时文本框会退回上次保存的值 */
  async function save(fieldId: string, value: unknown): Promise<boolean> {
    if (!record) return false;
    try {
      const data = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.update",
        { recordId: record.id, values: { [fieldId]: value } },
        token,
      );
      if (data.relationTitles && Object.keys(data.relationTitles).length > 0) {
        onRelationTitles?.(data.relationTitles);
      }
      onSaved(data.record);
      onError(null);
      return true;
    } catch (err) {
      onError(err instanceof Error ? err.message : "保存失败");
      return false;
    }
  }

  /** 顶部 32px 大标题直接改名，并与主标题文本字段双向同步 */
  async function saveTitle(raw: string): Promise<boolean> {
    if (!record) return false;
    const trimmed = raw.trim();
    const expectedTitle = trimmed || "未命名记录";
    try {
      if (titleField) {
        const data = await callOp<{ record: RecordRow }>(
          "record.update",
          { recordId: record.id, values: { [titleField.id]: trimmed } },
          token,
        );
        let nextRecord = data.record;
        if (nextRecord.title !== expectedTitle) {
          await callOp("node.updateTitle", { nodeId: record.id, title: expectedTitle }, token);
          nextRecord = { ...nextRecord, title: expectedTitle };
        }
        onSaved(nextRecord);
        onError(null);
        return true;
      }
      await callOp("node.updateTitle", { nodeId: record.id, title: expectedTitle }, token);
      onSaved({ ...record, title: expectedTitle, updatedAt: new Date().toISOString() });
      onError(null);
      return true;
    } catch (err) {
      onError(err instanceof Error ? err.message : "保存标题失败");
      return false;
    }
  }

  return (
    <aside ref={peekRef} className={styles.peek} role="dialog" aria-modal="false" aria-label={record.title || "无标题"}>
      <div className={styles.peekTop}>
        <div className={styles.topGroup}>
          <button ref={closeRef} className={styles.topBtn} onClick={onClose} aria-label="关闭侧边预览" title="关闭（Esc）" type="button">
            <CloseSideIcon />
          </button>
        </div>
        <div className={styles.topGroup}>
          <button className={styles.topBtn} data-dim onClick={onPrev} disabled={!onPrev} aria-label="上一条" title="上一条" type="button">
            <ChevronIcon dir="up" />
          </button>
          <button className={styles.topBtn} data-dim onClick={onNext} disabled={!onNext} aria-label="下一条" title="下一条" type="button">
            <ChevronIcon dir="down" />
          </button>
        </div>
      </div>
      <div className={styles.peekScroll}>
        <PeekTitle
          key={`title-${record.id}`}
          initial={initialTitle}
          label={titleField?.name ?? "记录标题"}
          onCommit={saveTitle}
        />
        <div className={styles.props}>
          {propFields.map((field) => (
            <div key={field.id} className={styles.propRow}>
              <div className={styles.propLabel}>
                <TypeIcon type={field.type} className={styles.propIcon} />
                <span className={styles.propName}>{field.name}</span>
              </div>
              <div className={styles.propValue} data-type={field.type}>
                <PeekControl
                  key={record.id}
                  field={field}
                  value={record.props[field.id]}
                  relationTitles={relationTitles}
                  onUpdateOptions={onUpdateFieldOptions ? (next) => onUpdateFieldOptions(field.id, next) : undefined}
                  token={token}
                  onSave={(v) => save(field.id, v)}
                  onError={onError}
                />
              </div>
            </div>
          ))}
        </div>
        <PeekBody key={`body-${record.id}`} recordId={record.id} token={token} onError={onError} />
        <div className={styles.peekFooter}>
          更新于 {new Date(record.updatedAt).toLocaleString()}
        </div>
      </div>
    </aside>
  );
}

/** 记录正文编辑区：展示记录模板写入的初始 Markdown 正文，失焦自动保存为块树 */
function PeekBody({
  recordId,
  token,
  onError,
}: {
  recordId: string;
  token: string;
  onError: (msg: string | null) => void;
}) {
  const [body, setBody] = useState("");
  const [loading, setLoading] = useState(true);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const committedRef = useRef("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    exportMarkdown(recordId, token, "none")
      .then((res) => {
        if (cancelled) return;
        setBody(res.markdown);
        committedRef.current = res.markdown;
      })
      .catch(() => {
        if (!cancelled) {
          setBody("");
          committedRef.current = "";
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [recordId, token]);

  async function commit() {
    if (body === committedRef.current) return;
    const prev = committedRef.current;
    committedRef.current = body;
    try {
      await saveNodeMarkdown(recordId, body, token);
      onError(null);
      setSavedAt("已保存");
    } catch (err) {
      committedRef.current = prev;
      onError(err instanceof Error ? err.message : "保存记录正文失败");
    }
  }

  return (
    <div className={styles.peekBodySection}>
      <div className={styles.peekBodyHeader}>
        <span>记录正文（支持 Markdown）</span>
        {savedAt && <span className={styles.peekBodyStatus}>{savedAt}</span>}
      </div>
      <textarea
        className={styles.peekBodyTextarea}
        aria-label="记录正文"
        placeholder={loading ? "加载正文中…" : "点击输入记录备注、行动项或 Markdown 内容…"}
        value={body}
        disabled={loading}
        onChange={(e) => {
          setSavedAt(null);
          setBody(e.target.value);
        }}
        onBlur={() => void commit()}
      />
    </div>
  );
}

/** 面板里的字段控件：选择类立即保存，文本类失焦保存；空值显示「空白」（10） */
function PeekControl({
  field,
  value,
  relationTitles,
  onUpdateOptions,
  token,
  onSave,
  onError,
}: {
  field: Field;
  value: unknown;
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

  if (field.type === "formula" || field.type === "rollup") {
    // 计算 / 汇总字段只读：显示服务端返回的派生结果
    const empty = value === null || value === undefined || value === "";
    return (
      <span className={styles.peekFormula} data-empty={empty || undefined} aria-label={field.name}>
        {empty ? "空白" : String(value)}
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

function PeekTitle({
  initial,
  label,
  onCommit,
}: {
  initial: string;
  label: string;
  onCommit: (v: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState(initial);
  const committedRef = useRef(initial);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  function resize() {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }

  useEffect(() => {
    if (document.activeElement === textareaRef.current) return;
    setValue(initial);
    committedRef.current = initial;
  }, [initial]);

  useEffect(() => {
    resize();
  }, [value]);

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
    <textarea
      ref={textareaRef}
      className={styles.peekTitle}
      data-peek-title="true"
      rows={1}
      value={value}
      placeholder="无标题"
      aria-label={label}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value.replace(/\n/g, ""))}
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

/* 10：顶部按钮 24×24，图标 16 */
const TOP_ICON = {
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

/** 10：关闭按钮是「»」形，表示收回右侧 */
function CloseSideIcon() {
  return <svg {...TOP_ICON}><path d="m6 17 5-5-5-5M13 17l5-5-5-5" /></svg>;
}

function ChevronIcon({ dir }: { dir: "up" | "down" }) {
  return <svg {...TOP_ICON}>{dir === "up" ? <path d="m18 15-6-6-6 6" /> : <path d="m6 9 6 6 6-6" />}</svg>;
}
