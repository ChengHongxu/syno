import { dismissOverlayOnEscape, registerOverlay } from "@syno/ui";
import { Suspense, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { FileCell } from "./FileCell.tsx";
import { RelationPicker, normalizeRelationArray } from "./RelationPicker.tsx";
import { AddFieldPopover } from "./AddFieldPopover.tsx";
import EditorBoundary from "../EditorBoundary.tsx";
import { LazyEditorPane } from "../lazyEditorPane.ts";
import styles from "./RecordPeek.module.css";
import collectionStyles from "./CollectionPane.module.css";
import { ExternalLinkIcon } from "../../components/icons.tsx";
import {
  DateValue,
  FormulaCellValue,
  OptionValue,
  StatusPill,
  Tag,
  TypeIcon,
  formatDate,
} from "./PropertyCells.tsx";
import {
  getOptionColor,
  getPrimaryFieldId,
  isSystemField,
  type FieldType,
  type NormalizedOption,
  type OptionItem,
  recordDisplayTitle,
  recordTitleValue,
} from "./optionUtils.ts";

export type RollupFn = "count" | "sum" | "avg" | "min" | "max" | "values" | "checked";
export type { FieldType, OptionItem };
export type PeekMode = "side" | "center";

const PEEK_MODE_KEY = "syno:peek-mode";

function readPeekMode(): PeekMode {
  try {
    return localStorage.getItem(PEEK_MODE_KEY) === "center" ? "center" : "side";
  } catch {
    return "side";
  }
}

function savePeekMode(mode: PeekMode): void {
  try {
    localStorage.setItem(PEEK_MODE_KEY, mode);
  } catch {
    /* ignore */
  }
}

export interface Field {
  id: string;
  name: string;
  type: FieldType;
  options?: OptionItem[];
  formula?: string;
  relationTarget?: string;
  bidirectional?: boolean;
  syncedPropertyId?: string;
  inverseFieldName?: string;
  uniqueIdPrefix?: string;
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
  createdAt?: string;
  updatedAt: string;
  _formulaErrors?: Record<string, string>;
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

/**
 * 记录预览面板（N5 升级）：
 * - 支持「侧边预览 (side)」与「居中预览 (center)」自由切换（持久化在 localStorage）；
 * - 顶部支持「在整页中打开」、上一条/下一条切换、删除记录；
 * - 属性表支持 13 种字段即时编辑，底部支持 `+ 添加属性` 实时扩展集合 Schema；
 * - 正文区直接嵌入完整 Yjs 协作块编辑器（LazyEditorPane embedded），彻底替代原生 textarea。
 */
export function RecordPeek({
  record,
  fields,
  relationTitles,
  onRelationTitles,
  onUpdateFieldOptions,
  onSchemaChanged,
  onOpenFullPage,
  onDeleted,
  onNodesChanged,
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
  onSchemaChanged?: (nextFields: Field[]) => void;
  onOpenFullPage?: (recordId: string) => void;
  onDeleted?: (recordId: string) => void;
  onNodesChanged?: () => void;
  token: string;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
  onClose: () => void;
  /** 上一条 / 下一条（D-26）；不传则按钮禁用 */
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const overlayId = useId();
  const peekRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const addPropBtnRef = useRef<HTMLButtonElement>(null);

  const [mode, setMode] = useState<PeekMode>(() => readPeekMode());
  const [addFieldAnchor, setAddFieldAnchor] = useState<DOMRect | null>(null);
  const [deleting, setDeleting] = useState(false);

  const toggleMode = () => {
    setMode((cur) => {
      const next: PeekMode = cur === "side" ? "center" : "side";
      savePeekMode(next);
      return next;
    });
  };

  const hasRecord = Boolean(record);
  useLayoutEffect(() => {
    const content = peekRef.current;
    if (!content) return;
    const active = document.activeElement;
    if (!openerRef.current && active instanceof HTMLElement) openerRef.current = active;
    const unregister = registerOverlay({ id: overlayId, content, opener: openerRef.current });
    closeRef.current?.focus({ preventScroll: true });
    return unregister;
  }, [overlayId, hasRecord, mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (addFieldAnchor) return;
      if (document.querySelector(".tippy-box")) return;
      dismissOverlayOnEscape(overlayId, e, () => {
        const active = document.activeElement;
        if (active instanceof HTMLElement && peekRef.current?.contains(active)) active.blur();
        onClose();
      });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [overlayId, onClose, addFieldAnchor]);

  if (!record) return null;

  const primaryId = getPrimaryFieldId(fields);
  const titleField =
    fields.find((f) => f.id === primaryId && f.type === "text") ??
    fields.find((f) => f.type === "text") ??
    null;
  const propFields = fields.filter((f) => !f.hidden && f.id !== titleField?.id);
  const initialTitle = recordTitleValue(record, titleField?.id);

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

  async function saveTitle(raw: string): Promise<boolean> {
    if (!record) return false;
    const trimmed = raw.trim();
    const expectedTitle = trimmed || UNTITLED_PAGE_LABEL;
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

  async function handleAddField(nextField: Field) {
    if (!record) return;
    const res = await callOp<{ fields: Field[] }>(
      "collection.updateSchema",
      { collectionId: record.collectionId, fields: [...fields, nextField] },
      token,
    );
    onSchemaChanged?.(res.fields);
    onError(null);
  }

  async function handleDeleteRecord() {
    if (!record || deleting) return;
    setDeleting(true);
    try {
      await callOp("node.delete", { nodeId: record.id }, token);
      onError(null);
      onClose();
      onDeleted?.(record.id);
      onNodesChanged?.();
    } catch (err) {
      onError(err instanceof Error ? err.message : "删除记录失败");
    } finally {
      setDeleting(false);
    }
  }

  const panel = (
    <aside
      ref={peekRef}
      className={mode === "center" ? `${styles.peek} ${styles.peekCenter}` : styles.peek}
      role="dialog"
      aria-modal={mode === "center"}
      aria-label={recordDisplayTitle(record)}
      tabIndex={-1}
      data-testid="record-peek"
      data-peek-mode={mode}
    >
      <div className={styles.peekTop}>
        <div className={styles.topGroup}>
          <button
            ref={closeRef}
            className={styles.topBtn}
            onClick={onClose}
            aria-label="关闭预览"
            title="关闭（Esc）"
            type="button"
          >
            <CloseSideIcon />
          </button>
          {onOpenFullPage && (
            <button
              className={styles.topActionBtn}
              data-testid="peek-open-full-page"
              onClick={() => {
                const targetId = record.id;
                onClose();
                onOpenFullPage(targetId);
              }}
              aria-label="在整页中打开"
              title="在整页中打开"
              type="button"
            >
              <ExpandPageIcon />
              <span>在整页中打开</span>
            </button>
          )}
          <button
            className={styles.topBtn}
            data-dim
            data-testid="peek-mode-toggle"
            onClick={toggleMode}
            aria-label={mode === "side" ? "切换为居中预览" : "切换为侧边预览"}
            title={mode === "side" ? "切换为居中预览" : "切换为侧边预览"}
            type="button"
          >
            {mode === "side" ? <CenterPeekIcon /> : <SidePeekIcon />}
          </button>
        </div>

        <div className={styles.topGroup}>
          <button
            className={styles.topBtn}
            data-dim
            onClick={onPrev}
            disabled={!onPrev}
            aria-label="上一条"
            title="上一条"
            type="button"
          >
            <ChevronIcon dir="up" />
          </button>
          <button
            className={styles.topBtn}
            data-dim
            onClick={onNext}
            disabled={!onNext}
            aria-label="下一条"
            title="下一条"
            type="button"
          >
            <ChevronIcon dir="down" />
          </button>
          <button
            className={`${styles.topBtn} ${styles.topBtnDanger}`}
            data-dim
            data-testid="peek-delete-record"
            onClick={() => void handleDeleteRecord()}
            disabled={deleting}
            aria-label="移至回收站"
            title="移至回收站"
            type="button"
          >
            <TrashMiniIcon />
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

        <div className={styles.props} data-testid="peek-props">
          {propFields.map((field) => (
            <div key={field.id} className={styles.propRow} data-field-id={field.id}>
              <div className={styles.propLabel}>
                <TypeIcon type={field.type} className={styles.propIcon} />
                <span className={styles.propName}>{field.name}</span>
              </div>
              <div className={styles.propValue} data-type={field.type}>
                <PeekControl
                  key={record.id}
                  field={field}
                  value={record.props[field.id]}
                  formulaError={record._formulaErrors?.[field.id]}
                  relationTitles={relationTitles}
                  onUpdateOptions={onUpdateFieldOptions ? (next) => onUpdateFieldOptions(field.id, next) : undefined}
                  token={token}
                  onSave={(v) => save(field.id, v)}
                  onError={onError}
                />
              </div>
            </div>
          ))}

          <div className={styles.addPropRow}>
            <button
              ref={addPropBtnRef}
              type="button"
              className={styles.addPropBtn}
              data-testid="peek-add-property"
              onClick={() => {
                const rect = addPropBtnRef.current?.getBoundingClientRect();
                if (rect) setAddFieldAnchor(rect);
              }}
            >
              <span aria-hidden>+</span>
              <span>添加属性</span>
            </button>
          </div>
        </div>

        <div className={styles.peekBodySection} data-testid="peek-editor-section">
          <EditorBoundary key={record.id} nodeId={record.id}>
            <Suspense
              fallback={
                <div className={collectionStyles.skeleton} role="status" aria-label="正在载入正文编辑器" aria-busy="true" />
              }
            >
              <LazyEditorPane
                key={record.id}
                nodeId={record.id}
                token={token}
                embedded
                onNavigateNode={(targetId) => {
                  onClose();
                  onOpenFullPage?.(targetId);
                }}
                onNodesChanged={onNodesChanged}
              />
            </Suspense>
          </EditorBoundary>
        </div>

        <div className={styles.peekFooter}>
          更新于 {new Date(record.updatedAt).toLocaleString()}
        </div>
      </div>

      {addFieldAnchor && (
        <AddFieldPopover
          anchor={addFieldAnchor}
          fields={fields}
          token={token}
          onCreateField={async (field) => {
            await handleAddField(field);
          }}
          onClose={() => setAddFieldAnchor(null)}
        />
      )}
    </aside>
  );

  return createPortal(
    mode === "center" ? (
      <div
        className={styles.centerBackdrop}
        data-testid="peek-center-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {panel}
      </div>
    ) : (
      panel
    ),
    document.body,
  );
}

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
      onClick={(e) => e.stopPropagation()}
    >
      {iconFailed ? (
        <ExternalLinkIcon size={16} />
      ) : (
        <img
          className={styles.favicon}
          src={`${origin}/favicon.ico`}
          alt=""
          width={14}
          height={14}
          onError={() => setIconFailed(true)}
        />
      )}
    </a>
  );
}

function CloseSideIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4.5 3.5 4.5 4.5-4.5 4.5" />
      <path d="m9 3.5 4.5 4.5L9 12.5" />
    </svg>
  );
}

function ExpandPageIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 2.5h4v4" />
      <path d="M6.5 13.5h-4v-4" />
      <path d="M13.5 2.5 8.8 7.2" />
      <path d="M2.5 13.5 7.2 8.8" />
    </svg>
  );
}

function CenterPeekIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <rect x="4.5" y="4.5" width="7" height="7" rx="1" />
    </svg>
  );
}

function SidePeekIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M8.5 2.5v11" />
    </svg>
  );
}

function TrashMiniIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5h10" />
      <path d="M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5" />
      <path d="M4.5 4.5 5 13a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1l.5-8.5" />
    </svg>
  );
}

function ChevronIcon({ dir }: { dir: "up" | "down" }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={dir === "up" ? "M4.5 10 8 6.5 11.5 10" : "M4.5 6.5 8 10l3.5-3.5"} />
    </svg>
  );
}
