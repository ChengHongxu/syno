import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import styles from "./PropertyCells.module.css";
import { DatePickerPopover } from "./DatePickerPopover.tsx";
import {
  STATUS_GROUPS,
  STATUS_GROUP_META,
  TAG_COLOR_LABELS,
  VIVID_TAG_COLORS,
  appendOption,
  formatDateValue,
  getOptionColor,
  normalizeOptions,
  setOptionColor,
  type DateFieldValue,
  type FieldType,
  type NormalizedOption,
  type OptionItem,
  type StatusGroup,
  type TagColor,
  type VividTagColor,
} from "./optionUtils.ts";

/**
 * 表格、看板、列表与侧边 peek 共用的属性值控件（N4 Notion 对齐版）。
 */

/* ------------------------------ 标签配色 ------------------------------ */

export const TAG_COLORS = VIVID_TAG_COLORS;
export type { TagColor, VividTagColor };

/** 解析选项颜色（兼容 string 与 { label, color, group }，未显式配置时按鲜明 10 色顺序分配） */
export function tagColor(
  options: readonly OptionItem[] | undefined,
  option: string,
  isStatus = false,
): TagColor {
  return getOptionColor(options, option, isStatus);
}

export function Tag({
  color,
  variant = "select",
  children,
  onRemove,
  removeLabel,
}: {
  color: TagColor;
  variant?: "select" | "multi";
  children: ReactNode;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  return (
    <span
      className={styles.tag}
      data-color={color}
      data-variant={variant}
      data-removable={onRemove ? "" : undefined}
      style={{
        "--option-bg": `var(--tag-${color}-bg)`,
        "--option-ink": `var(--tag-${color}-ink)`,
      } as CSSProperties}
    >
      <span className={styles.tagText}>{children}</span>
      {onRemove && (
        <button
          type="button"
          className={styles.tagRemove}
          aria-label={removeLabel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onRemove}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      )}
    </span>
  );
}

/** Notion 风格状态圆点胶囊（● 未开始 / ● 进行中 / ● 已完成） */
export function StatusPill({
  color,
  children,
  size = "md",
}: {
  color: TagColor;
  children: ReactNode;
  size?: "sm" | "md";
}) {
  return (
    <span className={styles.statusPill} data-color={color} data-size={size}>
      <span className={styles.statusDot} style={{ background: `var(--notion-text-${color}, var(--notion-text-gray))` }} aria-hidden="true" />
      <span className={styles.tagText}>{children}</span>
    </span>
  );
}

/* ------------------------------ 日期（自绘月历 + 时间 + 区间） ------------------------------ */

/** 单元格 / 卡片 / 筛选器友好日期格式 */
export function formatDate(raw: unknown): string {
  return formatDateValue(raw);
}

export function DateValue({
  value,
  label,
  placeholder,
  onSave,
}: {
  value: unknown;
  label: string;
  placeholder?: string;
  onSave: (v: string | DateFieldValue | null) => unknown;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const text = formatDateValue(value);

  return (
    <div className={styles.cellBox}>
      <button
        ref={btnRef}
        type="button"
        className={styles.valueBtn}
        onClick={() => setAnchor(btnRef.current?.getBoundingClientRect() ?? null)}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        aria-label={`${label}：${text || "空"}`}
        data-cell={label}
      >
        {text ? (
          <span className={styles.valueText}>{text}</span>
        ) : placeholder ? (
          <span className={styles.placeholder}>{placeholder}</span>
        ) : null}
      </button>
      {anchor && (
        <DatePickerPopover
          anchor={anchor}
          label={label}
          value={value}
          onSave={onSave}
          onClose={() => {
            setAnchor(null);
            btnRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------ 单选 / 多选 / 状态 ------------------------------ */

export function OptionValue({
  label,
  options,
  selected,
  multi,
  isStatus = false,
  placeholder,
  onChange,
  onUpdateOptions,
}: {
  label: string;
  options: readonly OptionItem[];
  selected: string[];
  multi: boolean;
  isStatus?: boolean;
  placeholder?: string;
  onChange: (next: string[]) => unknown;
  onUpdateOptions?: (next: NormalizedOption[]) => Promise<void> | void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  const close = useCallback(() => {
    setAnchor(null);
    btnRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={styles.valueBtn}
        aria-haspopup="listbox"
        aria-expanded={anchor !== null}
        aria-label={`${label}：${selected.length ? selected.join("、") : "空"}`}
        data-cell={label}
        onClick={() => setAnchor(btnRef.current?.getBoundingClientRect() ?? null)}
      >
        {selected.length > 0 ? (
          <span className={styles.tags}>
            {selected.map((o) =>
              isStatus ? (
                <StatusPill key={o} color={getOptionColor(options, o, true)}>
                  {o}
                </StatusPill>
              ) : (
                <Tag key={o} color={getOptionColor(options, o)} variant={multi ? "multi" : "select"}>
                  {o}
                </Tag>
              ),
            )}
          </span>
        ) : placeholder ? (
          <span className={styles.placeholder}>{placeholder}</span>
        ) : null}
      </button>
      {anchor &&
        createPortal(
          <OptionPopover
            anchor={anchor}
            label={label}
            options={options}
            selected={selected}
            multi={multi}
            isStatus={isStatus}
            onChange={onChange}
            onUpdateOptions={onUpdateOptions}
            onClose={close}
          />,
          document.body,
        )}
    </>
  );
}

const POPOVER_W = 304;

function OptionPopover({
  anchor,
  label,
  options,
  selected,
  multi,
  isStatus,
  onChange,
  onUpdateOptions,
  onClose,
}: {
  anchor: DOMRect;
  label: string;
  options: readonly OptionItem[];
  selected: string[];
  multi: boolean;
  isStatus: boolean;
  onChange: (next: string[]) => unknown;
  onUpdateOptions?: (next: NormalizedOption[]) => Promise<void> | void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [colorEditLabel, setColorEditLabel] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const listId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const normalized = useMemo(() => normalizeOptions(options, isStatus), [options, isStatus]);
  const trimmed = query.trim();
  const q = trimmed.toLowerCase();
  const shown = useMemo(
    () => normalized.filter((o) => o.label.toLowerCase().includes(q)),
    [normalized, q],
  );
  const exactExists = normalized.some((o) => o.label.toLowerCase() === q);
  const canCreate = Boolean(onUpdateOptions && trimmed.length > 0 && !exactExists);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  function pick(optionLabel: string) {
    if (multi) {
      void onChange(
        selected.includes(optionLabel)
          ? selected.filter((v) => v !== optionLabel)
          : [...selected, optionLabel],
      );
    } else {
      void onChange([optionLabel]);
      onClose();
    }
  }

  async function createOption(group?: StatusGroup) {
    if (!canCreate || !onUpdateOptions || creating) return;
    setCreating(true);
    try {
      const nextOpts = appendOption(normalized, trimmed, {
        isStatus,
        ...(isStatus ? { group: group ?? "in_progress" } : {}),
      });
      await onUpdateOptions(nextOpts);
      setQuery("");
      pick(trimmed);
    } finally {
      setCreating(false);
    }
  }

  async function changeColor(optionLabel: string, color: VividTagColor) {
    if (!onUpdateOptions) return;
    const nextOpts = setOptionColor(normalized, optionLabel, color, isStatus);
    await onUpdateOptions(nextOpts);
    setColorEditLabel(null);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      if (colorEditLabel) {
        setColorEditLabel(null);
      } else {
        onClose();
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (shown.length ? (i + 1) % shown.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (shown.length ? (i - 1 + shown.length) % shown.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (shown.length > 0 && (!canCreate || shown[Math.min(active, shown.length - 1)]?.label.toLowerCase() === q)) {
        const o = shown[Math.min(active, shown.length - 1)];
        if (o) pick(o.label);
      } else if (canCreate) {
        void createOption();
      } else if (shown.length > 0) {
        const o = shown[Math.min(active, shown.length - 1)];
        if (o) pick(o.label);
      }
    } else if (e.key === "Backspace" && query === "" && selected.length > 0) {
      void onChange(selected.slice(0, -1));
    }
  }

  const left = Math.max(8, Math.min(anchor.left - 1, window.innerWidth - POPOVER_W - 8));
  const estHeight = Math.min(380, window.innerHeight - 16);
  const top =
    anchor.top + estHeight <= window.innerHeight - 8
      ? Math.max(8, anchor.top - 1)
      : Math.max(8, window.innerHeight - estHeight - 8);

  function renderOptionRow(opt: NormalizedOption, idx: number) {
    const isSel = selected.includes(opt.label);
    const editingColor = colorEditLabel === opt.label;
    return (
      <li
        key={opt.label}
        id={`${listId}-${idx}`}
        role="option"
        aria-selected={isSel}
        className={styles.optionWrap}
      >
        <div
          className={styles.option}
          data-active={idx === Math.min(active, shown.length - 1) || undefined}
          onMouseEnter={() => setActive(idx)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => pick(opt.label)}
        >
          {isStatus ? (
            <StatusPill color={opt.color}>{opt.label}</StatusPill>
          ) : (
            <Tag color={opt.color} variant={multi ? "multi" : "select"}>{opt.label}</Tag>
          )}
          <span className={styles.optionRight}>
            {isSel && (
              <svg
                className={styles.check}
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d="M20 6 9 17l-5-5" />
              </svg>
            )}
            {onUpdateOptions && (
              <button
                type="button"
                className={styles.colorTrigger}
                aria-label={`修改「${opt.label}」颜色`}
                title="更改颜色"
                data-open={editingColor || undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  setColorEditLabel((cur) => (cur === opt.label ? null : opt.label));
                }}
              >
                <span className={styles.colorTriggerDot} data-color={opt.color} />
              </button>
            )}
          </span>
        </div>
        {editingColor && (
          <div
            className={styles.colorPalette}
            role="group"
            aria-label={`选择「${opt.label}」的颜色`}
            onMouseDown={(e) => e.preventDefault()}
          >
            {VIVID_TAG_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={styles.colorSwatch}
                data-color={c}
                data-selected={opt.color === c || undefined}
                aria-label={TAG_COLOR_LABELS[c]}
                title={TAG_COLOR_LABELS[c]}
                onClick={(e) => {
                  e.stopPropagation();
                  void changeColor(opt.label, c);
                }}
              />
            ))}
          </div>
        )}
      </li>
    );
  }

  return (
    <div
      ref={boxRef}
      className={styles.popover}
      data-testid={isStatus ? "status-popover" : "option-popover"}
      style={{ left, top, width: POPOVER_W, maxHeight: window.innerHeight - top - 8 }}
      onKeyDown={onKeyDown}
    >
      <div className={styles.popInput}>
        {selected.map((o) =>
          isStatus ? (
            <StatusPill key={o} color={getOptionColor(normalized, o, true)}>
              {o}
            </StatusPill>
          ) : (
            <Tag
              key={o}
              color={getOptionColor(normalized, o)}
              variant={multi ? "multi" : "select"}
              onRemove={() => void onChange(selected.filter((v) => v !== o))}
              removeLabel={`移除「${o}」`}
            >
              {o}
            </Tag>
          ),
        )}
        <input
          ref={inputRef}
          className={styles.search}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          placeholder={onUpdateOptions ? "搜索或创建选项…" : "搜索选项…"}
          aria-label={`搜索「${label}」的选项`}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown.length ? `${listId}-${Math.min(active, shown.length - 1)}` : undefined}
        />
      </div>

      {isStatus ? (
        <div className={styles.statusSections} role="listbox" id={listId} aria-label={label}>
          {STATUS_GROUPS.map((grp) => {
            const grpItems = shown.filter((o) => (o.group ?? "in_progress") === grp);
            if (q && grpItems.length === 0) return null;
            return (
              <div key={grp} className={styles.statusSection} data-status-group={grp}>
                <div className={styles.statusGroupHead}>{STATUS_GROUP_META[grp].label}</div>
                <ul className={styles.list}>
                  {grpItems.map((opt) => renderOptionRow(opt, shown.indexOf(opt)))}
                </ul>
              </div>
            );
          })}
          {canCreate && (
            <button
              type="button"
              className={styles.createOptionBtn}
              disabled={creating}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void createOption("in_progress")}
            >
              + 创建状态「{trimmed}」
            </button>
          )}
        </div>
      ) : (
        <>
          <div className={styles.groupHead}>
            {normalized.length
              ? onUpdateOptions
                ? "选择选项（点右侧色点改色）"
                : "选择一个选项"
              : "输入名称回车创建选项"}
          </div>
          <ul
            className={styles.list}
            role="listbox"
            id={listId}
            aria-multiselectable={multi || undefined}
            aria-label={label}
          >
            {shown.map((opt, idx) => renderOptionRow(opt, idx))}
            {canCreate && (
              <li>
                <button
                  type="button"
                  className={styles.createOptionBtn}
                  disabled={creating}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void createOption()}
                >
                  + 创建「{trimmed}」
                </button>
              </li>
            )}
            {normalized.length > 0 && shown.length === 0 && !canCreate && (
              <li className={styles.noMatch}>没有匹配的选项</li>
            )}
          </ul>
        </>
      )}
    </div>
  );
}

/* ------------------------------ 计算 / 系统只读值与公式错误提示 ------------------------------ */

export function formatComputedDisplayValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw.toLocaleString("zh-CN", { maximumFractionDigits: 4 }) : "";
  }
  if (typeof raw === "boolean") return raw ? "是" : "否";
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && "start" in raw) {
    return formatDateValue(raw);
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => formatComputedDisplayValue(item)).filter(Boolean).join(", ");
  }
  return String(raw);
}

/** 渲染公式/汇总单元格：当公式求值出错时，呈现克制的红色错误提示与 hover tooltip，不再静默留白 */
export function FormulaCellValue({
  value,
  error,
  label,
  emptyText = "",
  className,
}: {
  value: unknown;
  error?: string;
  label: string;
  emptyText?: string;
  className?: string;
}) {
  if (error) {
    return (
      <span
        className={`${styles.formulaError} ${className ?? ""}`}
        title={`公式错误：${error}`}
        aria-label={`${label}：公式错误 ${error}`}
        data-formula-error="true"
      >
        <span className={styles.formulaErrorIcon} aria-hidden="true">!</span>
        <span className={styles.formulaErrorText}>公式错误</span>
      </span>
    );
  }
  const text = formatComputedDisplayValue(value);
  return (
    <span className={className} data-empty={!text || undefined} aria-label={label}>
      {text || emptyText}
    </span>
  );
}

/* ------------------------------ 类型图标（含主标题列 Aa 与全部字段类型） ------------------------------ */

export type PropType = FieldType;

/** 列头 / peek 标签前的 16×16 类型图标，主标题列显示 Notion 风格 Aa 字形 */
export function TypeIcon({
  type,
  primary,
  className,
}: {
  type: PropType;
  primary?: boolean;
  className?: string;
}) {
  if (primary) {
    return (
      <span className={`${styles.aaIcon} ${className ?? ""}`} aria-hidden="true">
        Aa
      </span>
    );
  }
  const p = {
    className,
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.9,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (type) {
    case "number":
      return (
        <svg {...p}>
          <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />
        </svg>
      );
    case "select":
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="9" />
          <path d="m8 11 4 4 4-4" />
        </svg>
      );
    case "multiSelect":
      return (
        <svg {...p}>
          <path d="M9 6h11M9 12h11M9 18h11" />
          <path d="m3 6 1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2" />
        </svg>
      );
    case "status":
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="8.5" strokeDasharray="4 3" />
          <circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />
        </svg>
      );
    case "date":
      return (
        <svg {...p}>
          <rect x="3" y="4" width="18" height="17" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
      );
    case "person":
      return (
        <svg {...p}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21a8 8 0 0 1 16 0" />
        </svg>
      );
    case "checkbox":
      return (
        <svg {...p}>
          <rect x="3" y="3" width="18" height="18" rx="3" />
          <path d="m8 12 3 3 5-6" />
        </svg>
      );
    case "url":
      return (
        <svg {...p}>
          <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
          <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
        </svg>
      );
    case "formula":
      return (
        <svg {...p}>
          <path d="M18 4H6l6 8-6 8h12" />
        </svg>
      );
    case "relation":
      return (
        <svg {...p}>
          <path d="M7 17 17 7M8 7h9v9" />
        </svg>
      );
    case "rollup":
      return (
        <svg {...p}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5M8 11h6M11 8v6" />
        </svg>
      );
    case "file":
      return (
        <svg {...p}>
          <path d="m21 11-8.5 8.5a6 6 0 0 1-8.5-8.5L12.5 2.5a4 4 0 0 1 5.7 5.7L9.6 16.8a2 2 0 0 1-2.8-2.8L15 6" />
        </svg>
      );
    case "createdTime":
    case "lastEditedTime":
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    case "createdBy":
    case "lastEditedBy":
      return (
        <svg {...p}>
          <circle cx="10" cy="8" r="3.5" />
          <path d="M3.5 20a6.5 6.5 0 0 1 13 0" />
          <path d="m17 11 2 2 3-3" />
        </svg>
      );
    case "uniqueId":
      return (
        <svg {...p}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="M8 9v6M12 9h3a2 2 0 0 1 0 4h-3V9z" />
        </svg>
      );
    default:
      return (
        <svg {...p}>
          <path d="M4 6h16M4 12h16M4 18h10" />
        </svg>
      );
  }
}
