import { Button } from "@syno/ui";
import { useId, useMemo, useState } from "react";
import styles from "./TableView.module.css";
import type { Field } from "./RecordPeek.tsx";
import { getOptionLabels, normalizeOptions } from "./optionUtils.ts";

/** 底部浮动批量操作条 */
export function TableBatchBar({
  count,
  fields,
  onApply,
  onDelete,
  onClear,
}: {
  count: number;
  fields: Field[];
  onApply: (fieldId: string, value: unknown) => Promise<void>;
  onDelete: () => Promise<void>;
  onClear: () => void;
}) {
  const batchId = useId();
  const defaultField =
    fields.find((f) => f.type === "status") ??
    fields.find((f) => f.type === "select") ??
    fields[0];
  const [fieldId, setFieldId] = useState(defaultField?.id ?? "");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const activeField = fields.find((f) => f.id === fieldId) ?? defaultField ?? null;
  const activeId = activeField?.id ?? "";
  const optionLabels = useMemo(() => {
    if (!activeField) return [];
    if (activeField.type === "status") {
      return normalizeOptions(activeField.options, true).map((o) => o.label);
    }
    return getOptionLabels(activeField.options);
  }, [activeField]);

  async function apply() {
    if (!activeField || busy) return;
    setBusy(true);
    try {
      let nextVal: unknown = value;
      if (activeField.type === "checkbox") {
        nextVal = value === "true";
      } else if (activeField.type === "select" || activeField.type === "status") {
        nextVal = value === "" ? null : value;
      }
      await onApply(activeField.id, nextVal);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.batchBar} role="region" aria-label="批量操作" data-testid="table-batch-bar">
      <span className={styles.batchCount}>已选 {count} 项</span>
      {activeField && (
        <>
          <span className={styles.batchSep} />
          <select
            id={`${batchId}-field`}
            name="batchField"
            className={styles.batchSelect}
            value={activeId}
            aria-label="批量修改属性字段"
            data-testid="batch-field-select"
            onChange={(e) => {
              const nextId = e.target.value;
              setFieldId(nextId);
              const nextF = fields.find((f) => f.id === nextId);
              setValue(nextF?.type === "checkbox" ? "true" : "");
            }}
          >
            {fields.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>

          {activeField.type === "status" || activeField.type === "select" ? (
            <select
              id={`${batchId}-value-option`}
              name="batchValue"
              className={styles.batchSelect}
              value={value}
              aria-label="批量修改属性值"
              data-testid="batch-value-select"
              onChange={(e) => setValue(e.target.value)}
            >
              <option value="">（清空）</option>
              {optionLabels.map((lbl) => (
                <option key={lbl} value={lbl}>
                  {lbl}
                </option>
              ))}
            </select>
          ) : activeField.type === "checkbox" ? (
            <select
              id={`${batchId}-value-checkbox`}
              name="batchValue"
              className={styles.batchSelect}
              value={value || "true"}
              aria-label="批量修改勾选状态"
              data-testid="batch-value-select"
              onChange={(e) => setValue(e.target.value)}
            >
              <option value="true">已勾选</option>
              <option value="false">未勾选</option>
            </select>
          ) : (
            <input
              id={`${batchId}-value-text`}
              name="batchValue"
              type="text"
              className={styles.batchInput}
              value={value}
              placeholder="输入新值…"
              aria-label="批量修改文本值"
              onChange={(e) => setValue(e.target.value)}
            />
          )}

          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={busy}
            data-testid="batch-apply-btn"
            onClick={() => void apply()}
          >
            {busy ? "应用中…" : "批量修改"}
          </Button>
        </>
      )}
      <span className={styles.batchSep} />
      <Button
        type="button"
        variant="danger"
        size="sm"
        disabled={deleting}
        data-testid="batch-delete-btn"
        onClick={async () => {
          setDeleting(true);
          try {
            await onDelete();
          } finally {
            setDeleting(false);
          }
        }}
      >
        {deleting ? "删除中…" : `批量删除 (${count})`}
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={onClear}>
        取消
      </Button>
    </div>
  );
}
