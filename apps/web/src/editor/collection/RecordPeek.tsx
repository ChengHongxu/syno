import { dismissOverlayOnEscape, OverlayContext, registerOverlay } from "@syno/ui";
import { Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EditableRecordTags } from "./RecordTags.tsx";
import { DISPATCH_TASK_LABEL } from "../../lib/domain-labels.ts";
import type { AgentDispatchDetail } from "../../layout/shell/types.ts";
import { callOp } from "../../lib/api.ts";
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { PeekControl, PeekTitle } from "./RecordControls.tsx";
import { AddFieldPopover } from "./AddFieldPopover.tsx";
import EditorBoundary from "../EditorBoundary.tsx";
import { LazyEditorPane } from "../lazyEditorPane.ts";
import styles from "./RecordPeek.module.css";
import collectionStyles from "./CollectionPane.module.css";
import { AgentIcon, TagIcon } from "../../components/icons.tsx";
import { TypeIcon } from "./PropertyCells.tsx";
import {
  getPrimaryFieldId,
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
  tags?: string[];
  _formulaErrors?: Record<string, string>;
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
  onDispatchAgent,
  overModal,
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
  onDispatchAgent?: (detail: AgentDispatchDetail) => void;
  overModal?: boolean;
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
  const parentId = useContext(OverlayContext);
  const backdropRef = useRef<HTMLDivElement>(null);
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

  const blurAndClose = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && peekRef.current?.contains(active)) active.blur();
    onClose();
  }, [onClose]);

  const hasRecord = Boolean(record);
  useLayoutEffect(() => {
    const content = peekRef.current;
    if (!content) return;
    const active = document.activeElement;
    if (!openerRef.current && active instanceof HTMLElement) openerRef.current = active;
    const unregister = registerOverlay({ id: overlayId, parentId, content, layer: backdropRef.current ?? content, opener: openerRef.current });
    closeRef.current?.focus({ preventScroll: true });
    return unregister;
  }, [overlayId, parentId, hasRecord, mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector(".tippy-box")) return;
      dismissOverlayOnEscape(overlayId, e, blurAndClose);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [overlayId, blurAndClose]);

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
      data-over-modal={overModal && mode === "side" || undefined}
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
          {onDispatchAgent && <button type="button" className={styles.topBtn} aria-label={DISPATCH_TASK_LABEL}
            title={DISPATCH_TASK_LABEL}
            onClick={() => onDispatchAgent({ nodeId: record.id, nodeTitle: recordDisplayTitle(record) })}><AgentIcon /></button>}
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
          <div className={styles.propRow}>
            <div className={styles.propLabel}><TagIcon className={styles.propIcon} /><span className={styles.propName}>标签</span></div>
            <div className={styles.propValue}>
              <EditableRecordTags key={record.id} record={record} token={token} onSaved={onSaved} onError={onError} />
            </div>
          </div>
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
    <OverlayContext.Provider value={overlayId}>
      {mode === "center" ? (
        <div
          ref={backdropRef}
          className={styles.centerBackdrop}
          data-over-modal={overModal || undefined}
          data-testid="peek-center-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) blurAndClose();
          }}
        >
          {panel}
        </div>
      ) : panel}
    </OverlayContext.Provider>,
    document.body,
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
