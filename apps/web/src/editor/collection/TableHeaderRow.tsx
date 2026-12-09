import { Button, IconButton } from "@syno/ui";
import { useRef, type RefObject } from "react";
import styles from "./TableView.module.css";
import type { Field } from "./RecordPeek.tsx";
import { TypeIcon } from "./PropertyCells.tsx";
import type { SortRule } from "./FilterPanel.tsx";

export function TableHeaderRow({
  collectionId,
  orderedFields,
  primaryFieldId,
  sorts,
  widths,
  defaultColWidth,
  allChecked,
  selectAllRef,
  renamingFieldId,
  renameDraft,
  onToggleSelectAll,
  onRenameDraftChange,
  onCommitRename,
  onCancelRename,
  onToggleColMenu,
  onPreviewWidth,
  onCommitWidth,
  onOpenAddField,
}: {
  collectionId: string;
  orderedFields: Field[];
  primaryFieldId: string | null;
  sorts: SortRule[];
  widths: Record<string, number>;
  defaultColWidth: (field: Field, isPrimary: boolean) => number;
  allChecked: boolean;
  selectAllRef: RefObject<HTMLInputElement | null>;
  renamingFieldId: string | null;
  renameDraft: string;
  onToggleSelectAll: () => void;
  onRenameDraftChange: (v: string) => void;
  onCommitRename: (fieldId: string) => void;
  onCancelRename: () => void;
  onToggleColMenu: (field: Field, anchor: DOMRect) => void;
  onPreviewWidth: (fieldId: string, width: number) => void;
  onCommitWidth: (fieldId: string, width: number) => void;
  onOpenAddField: (anchor: DOMRect) => void;
}) {
  return (
    <thead>
      <tr>
        <th scope="col" className={styles.checkTh}>
          <input
            id={`table-select-all-${collectionId}`}
            name="tableSelectAll"
            ref={selectAllRef}
            type="checkbox"
            className={styles.rowCheck}
            checked={allChecked}
            onChange={onToggleSelectAll}
            aria-label="全选记录"
            data-testid="table-select-all"
          />
        </th>
        {orderedFields.map((f) => {
          const isPrimary = f.id === primaryFieldId;
          const isRenaming = renamingFieldId === f.id;
          return (
            <th
              key={f.id}
              scope="col"
              data-type={f.type}
              data-field-id={f.id}
              data-primary={isPrimary ? "true" : undefined}
            >
              {isRenaming ? (
                <div className={styles.thRenameWrap}>
                  <TypeIcon type={f.type} primary={isPrimary} className={styles.typeIcon} />
                  <input
                    id={`table-col-rename-${collectionId}-${f.id}`}
                    name="columnRename"
                    className={styles.thRenameInput}
                    value={renameDraft}
                    autoFocus
                    aria-label="重命名列"
                    data-testid="col-rename-input"
                    onChange={(e) => onRenameDraftChange(e.target.value)}
                    onBlur={() => onCommitRename(f.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.currentTarget.blur();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        onCancelRename();
                      }
                    }}
                  />
                </div>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="lg"
                  className={styles.thBtn}
                  onClick={(e) => onToggleColMenu(f, e.currentTarget.getBoundingClientRect())}
                  title={`点击打开「${f.name}」列操作菜单`}
                >
                  <TypeIcon type={f.type} primary={isPrimary} className={styles.typeIcon} />
                  <span className={styles.thName}>{f.name}</span>
                  {f.sensitive && (
                    <span className={styles.sensitiveBadge} title="敏感字段：Agent 修改需人工审批">
                      敏感
                    </span>
                  )}
                  <SortMark sorts={sorts} fieldId={f.id} />
                </Button>
              )}
              <ColumnResizer
                fieldId={f.id}
                width={widths[f.id]}
                defaultWidth={defaultColWidth(f, isPrimary)}
                onPreview={onPreviewWidth}
                onCommit={onCommitWidth}
              />
            </th>
          );
        })}
        <th className={styles.tailTh}>
          <span className={styles.tailBtns}>
            <IconButton
              size="sm"
              onClick={(e) => onOpenAddField(e.currentTarget.getBoundingClientRect())}
              aria-label="添加字段"
              title="添加属性列"
              data-testid="table-add-field-btn"
              type="button"
            >
              <svg
                width={15}
                height={15}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.9}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
            </IconButton>
          </span>
        </th>
      </tr>
    </thead>
  );
}

function SortMark({ sorts, fieldId }: { sorts: SortRule[]; fieldId: string }) {
  const i = sorts.findIndex((s) => s.field === fieldId);
  if (i < 0) return null;
  const s = sorts[i]!;
  const label = `${s.dir === "asc" ? "升序" : "降序"}${sorts.length > 1 ? `，第 ${i + 1} 优先` : ""}`;
  return (
    <span className={styles.sortMark} aria-label={label} data-sort-dir={s.dir}>
      {s.dir === "asc" ? "↑" : "↓"}
      {sorts.length > 1 && <sup>{i + 1}</sup>}
    </span>
  );
}

function ColumnResizer({
  fieldId,
  width,
  defaultWidth,
  onPreview,
  onCommit,
}: {
  fieldId: string;
  width: number | undefined;
  defaultWidth: number;
  onPreview: (fieldId: string, width: number) => void;
  onCommit: (fieldId: string, width: number) => void;
}) {
  const start = useRef<{ x: number; base: number } | null>(null);

  function begin(e: React.PointerEvent<HTMLSpanElement>) {
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const base = width ?? el.parentElement?.getBoundingClientRect().width ?? defaultWidth;
    start.current = { x: e.clientX, base };
    document.body.style.cursor = "col-resize";
  }

  function move(e: React.PointerEvent<HTMLSpanElement>) {
    const s = start.current;
    if (!s) return;
    onPreview(fieldId, s.base + (e.clientX - s.x));
  }

  function end(e: React.PointerEvent<HTMLSpanElement>) {
    const s = start.current;
    if (!s) return;
    start.current = null;
    document.body.style.cursor = "";
    e.currentTarget.releasePointerCapture(e.pointerId);
    onCommit(fieldId, s.base + (e.clientX - s.x));
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLSpanElement>) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const delta = e.key === "ArrowRight" ? 16 : -16;
    onCommit(fieldId, (width ?? defaultWidth) + delta);
  }

  return (
    <span
      className={styles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整列宽"
      tabIndex={0}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
    />
  );
}
