import { Button } from "@syno/ui";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import styles from "./TableView.module.css";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import {
  CALC_LABELS,
  COMMON_CALCS,
  NUMERIC_CALCS,
  computeCalculation,
  type CalcType,
} from "./optionUtils.ts";

/** 表格列尾统计行（Calculate） */
export function TableFooterRow({
  orderedFields,
  primaryFieldId,
  calculations,
  visibleRows,
  onToggleCalcMenu,
}: {
  orderedFields: Field[];
  primaryFieldId: string | null;
  calculations: Record<string, CalcType>;
  visibleRows: RecordRow[];
  onToggleCalcMenu: (field: Field, anchor: DOMRect) => void;
}) {
  return (
    <tfoot>
      <tr className={styles.calcRow} data-testid="table-calc-row">
        <td className={styles.calcCheckTd} />
        {orderedFields.map((f) => {
          const isPrimary = f.id === primaryFieldId;
          const activeCalc = calculations[f.id] ?? "none";
          const result = computeCalculation(activeCalc, f.id, visibleRows);
          return (
            <td
              key={f.id}
              data-type={f.type}
              className={isPrimary ? styles.calcPrimaryTd : undefined}
            >
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={styles.calcBtn}
                data-has-calc={result ? "true" : undefined}
                data-calc-field={f.id}
                data-testid={`calc-btn-${f.id}`}
                aria-haspopup="menu"
                aria-label={`「${f.name}」列统计：${result ?? "计算"}`}
                onClick={(e) => onToggleCalcMenu(f, e.currentTarget.getBoundingClientRect())}
              >
                {result ?? "＋ 计算"}
              </Button>
            </td>
          );
        })}
        <td />
      </tr>
    </tfoot>
  );
}

/** 列尾统计选择菜单 */
export function CalcMenuPopover({
  anchor,
  field,
  current,
  numeric,
  onSelect,
  onClose,
}: {
  anchor: DOMRect;
  field: Field;
  current: CalcType;
  numeric: boolean;
  onSelect: (calc: CalcType) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const menuH = numeric ? 300 : 185;
  const width = 176;
  const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
  const spaceBelow = window.innerHeight - anchor.bottom - 8;
  const top = spaceBelow >= menuH ? anchor.bottom + 4 : Math.max(8, anchor.top - menuH - 4);

  return createPortal(
    <div
      ref={ref}
      className={styles.calcPopover}
      style={{ left, top, width }}
      role="menu"
      aria-label={`「${field.name}」统计方式`}
      data-testid="calc-menu-popover"
    >
      <div className={styles.calcPopSection}>通用统计</div>
      {COMMON_CALCS.map((c) => (
        <Button
          variant="ghost"
          size="sm"
          key={c}
          type="button"
          role="menuitemradio"
          aria-checked={current === c}
          className={styles.calcMenuItem}
          data-active={current === c ? "true" : undefined}
          data-calc-option={c}
          onClick={() => onSelect(c)}
        >
          <span>{CALC_LABELS[c]}</span>
          {current === c && <span className={styles.calcCheck}>✓</span>}
        </Button>
      ))}
      {numeric && (
        <>
          <div className={styles.calcDivider} />
          <div className={styles.calcPopSection}>数值统计</div>
          {NUMERIC_CALCS.map((c) => (
            <Button
              variant="ghost"
              size="sm"
              key={c}
              type="button"
              role="menuitemradio"
              aria-checked={current === c}
              className={styles.calcMenuItem}
              data-active={current === c ? "true" : undefined}
              data-calc-option={c}
              onClick={() => onSelect(c)}
            >
              <span>{CALC_LABELS[c]}</span>
              {current === c && <span className={styles.calcCheck}>✓</span>}
            </Button>
          ))}
        </>
      )}
    </div>,
    document.body,
  );
}
