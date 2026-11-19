import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import styles from "./PropertyCells.module.css";

/**
 * 表格与侧边 peek 共用的属性值控件（08 / 10 实测）。
 *
 * 放在一处是为了让同一个值在表格、peek 里长得一样、改法一样：
 * 单选 / 多选显示成标签，点开是同一个下拉；日期显示成「2026年11月2日」。
 */

/* ------------------------------ 标签配色 ------------------------------ */

/** 08 的 10 种标签色，顺序同 Notion 选项颜色菜单 */
export const TAG_COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
export type TagColor = (typeof TAG_COLORS)[number];

/**
 * 选项颜色按它在字段 options 里的序号轮换（拍板#6 / D-19）。
 * schema 里没存颜色，用序号映射能保证同一个选项在各视图颜色一致；
 * 用户自选颜色是 X-05，本轮不做。
 */
export function tagColor(options: readonly string[] | undefined, option: string): TagColor {
  const i = (options ?? []).indexOf(option);
  return TAG_COLORS[(i < 0 ? 0 : i) % TAG_COLORS.length] ?? "default";
}

export function Tag({ color, children, onRemove, removeLabel }: {
  color: TagColor;
  children: ReactNode;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  return (
    <span className={styles.tag} data-color={color} data-removable={onRemove ? "" : undefined}>
      <span className={styles.tagText}>{children}</span>
      {onRemove && (
        <button
          type="button"
          className={styles.tagRemove}
          aria-label={removeLabel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onRemove}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      )}
    </span>
  );
}

/* ------------------------------ 日期 ------------------------------ */

/** 解析存储的日期：纯 YYYY-MM-DD 按本地日历日理解，免得负时区下差一天 */
function parseDate(raw: unknown): Date | null {
  if (typeof raw !== "string" || raw === "") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 08：显示为 `2026年11月2日`；空值返回空串（表格里什么都不显示） */
export function formatDate(raw: unknown): string {
  const d = parseDate(raw);
  return d ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日` : "";
}

/** 存储值 → <input type="date"> 需要的 YYYY-MM-DD（按本地时区） */
export function toDateInput(raw: unknown): string {
  const d = parseDate(raw);
  if (!d) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 日期值（D-16 退一步做法）：
 * 显示中文格式、空值留白；点击仍调浏览器原生日期选择器（showPicker），
 * 原生 input 藏在格子底边，所以选择器出现在格子下方，和 08 的位置一致。
 * 248 宽的自绘日历没做，见 REQUESTS.md。
 */
export function DateValue({ value, label, placeholder, onSave }: {
  value: unknown;
  label: string;
  placeholder?: string;
  onSave: (v: string) => unknown;
}) {
  const nativeRef = useRef<HTMLInputElement>(null);
  const text = formatDate(value);

  function openPicker() {
    const el = nativeRef.current;
    if (!el) return;
    try {
      el.showPicker();
    } catch {
      el.focus(); // 不支持 showPicker 的浏览器：退回到聚焦原生控件，键盘仍能改
    }
  }

  return (
    <div className={styles.cellBox}>
      <button
        type="button"
        className={styles.valueBtn}
        onClick={openPicker}
        aria-label={`${label}：${text || "空"}`}
        data-cell={label}
      >
        {text ? <span className={styles.valueText}>{text}</span> : placeholder ? <span className={styles.placeholder}>{placeholder}</span> : null}
      </button>
      <input
        ref={nativeRef}
        type="date"
        className={styles.dateNative}
        tabIndex={-1}
        aria-hidden
        value={toDateInput(value)}
        onChange={(e) => void onSave(e.target.value)}
      />
    </div>
  );
}

/* ------------------------------ 单选 / 多选 ------------------------------ */

/**
 * 单选 / 多选值（D-17 / D-18）：只显示已选标签，空值留白（peek 里显示占位）。
 * 点击后弹出 300 宽下拉，盖住格子左上角（08：弹层左上角贴格子 −1px），
 * 顶部是已选标签 + 搜索框，下面是选项列表。
 */
export function OptionValue({ label, options, selected, multi, placeholder, onChange }: {
  label: string;
  options: readonly string[];
  selected: string[];
  multi: boolean;
  placeholder?: string;
  onChange: (next: string[]) => unknown;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  function close() {
    setAnchor(null);
    btnRef.current?.focus();
  }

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
            {selected.map((o) => <Tag key={o} color={tagColor(options, o)}>{o}</Tag>)}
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
            onChange={onChange}
            onClose={close}
          />,
          document.body,
        )}
    </>
  );
}

const POPOVER_W = 300; /* 08：select / multiSelect 下拉 300 宽 */

function OptionPopover({ anchor, label, options, selected, multi, onChange, onClose }: {
  anchor: DOMRect;
  label: string;
  options: readonly string[];
  selected: string[];
  multi: boolean;
  onChange: (next: string[]) => unknown;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const shown = options.filter((o) => o.toLowerCase().includes(q));

  useEffect(() => {
    inputRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) onClose();
    };
    // 位置是打开那一刻量的；外面滚动后弹层会和格子错开，直接收起
    const onScroll = (e: Event) => {
      if (!boxRef.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  function pick(o: string) {
    if (multi) {
      void onChange(selected.includes(o) ? selected.filter((v) => v !== o) : [...selected, o]);
    } else {
      void onChange([o]);
      onClose();
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    // 弹层里的按键不外传：Esc 只收起下拉，不连带关掉 peek
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (shown.length ? (i + 1) % shown.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (shown.length ? (i - 1 + shown.length) % shown.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const o = shown[Math.min(active, shown.length - 1)];
      if (o !== undefined) pick(o);
    } else if (e.key === "Backspace" && query === "" && selected.length > 0) {
      void onChange(selected.slice(0, -1));
    }
  }

  const left = Math.max(8, Math.min(anchor.left - 1, window.innerWidth - POPOVER_W - 8));
  const top = Math.max(8, anchor.top - 1);

  return (
    <div
      ref={boxRef}
      className={styles.popover}
      style={{ left, top, width: POPOVER_W, maxHeight: window.innerHeight - top - 8 }}
      onKeyDown={onKeyDown}
    >
      <div className={styles.popInput}>
        {selected.map((o) => (
          <Tag
            key={o}
            color={tagColor(options, o)}
            onRemove={() => void onChange(selected.filter((v) => v !== o))}
            removeLabel={`移除「${o}」`}
          >
            {o}
          </Tag>
        ))}
        <input
          ref={inputRef}
          className={styles.search}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setActive(0); }}
          placeholder="搜索选项…"
          aria-label={`搜索「${label}」的选项`}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown.length ? `${listId}-${Math.min(active, shown.length - 1)}` : undefined}
        />
      </div>
      <div className={styles.groupHead}>{options.length ? "选择一个选项" : "这个字段还没有选项，到「字段设置」里添加"}</div>
      <ul className={styles.list} role="listbox" id={listId} aria-multiselectable={multi || undefined} aria-label={label}>
        {shown.map((o, i) => (
          <li
            key={o}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={selected.includes(o)}
            className={styles.option}
            data-active={i === Math.min(active, shown.length - 1) || undefined}
            onMouseEnter={() => setActive(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(o)}
          >
            <Tag color={tagColor(options, o)}>{o}</Tag>
            {selected.includes(o) && (
              <svg className={styles.check} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M20 6 9 17l-5-5" />
              </svg>
            )}
          </li>
        ))}
        {options.length > 0 && shown.length === 0 && <li className={styles.noMatch}>没有匹配的选项</li>}
      </ul>
    </div>
  );
}

/* ------------------------------ 类型图标 ------------------------------ */

export type PropType = "text" | "number" | "select" | "multiSelect" | "date" | "person" | "checkbox" | "url" | "formula" | "relation" | "rollup" | "file";

/** D-04：列头 / peek 标签前的 16×16 类型图标，颜色继承 currentColor */
export function TypeIcon({ type, className }: { type: PropType; className?: string }) {
  const p = {
    className,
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
  switch (type) {
    case "number":
      return <svg {...p}><path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" /></svg>;
    case "select":
      return <svg {...p}><circle cx="12" cy="12" r="9" /><path d="m8 11 4 4 4-4" /></svg>;
    case "multiSelect":
      return <svg {...p}><path d="M9 6h11M9 12h11M9 18h11" /><path d="m3 6 1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2" /></svg>;
    case "date":
      return <svg {...p}><rect x="3" y="4" width="18" height="17" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" /></svg>;
    case "person":
      return <svg {...p}><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>;
    case "checkbox":
      return <svg {...p}><rect x="3" y="3" width="18" height="18" rx="3" /><path d="m8 12 3 3 5-6" /></svg>;
    case "url":
      return <svg {...p}><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></svg>;
    case "formula":
      return <svg {...p}><path d="M18 4H6l6 8-6 8h12" /></svg>;
    case "relation":
      return <svg {...p}><path d="M7 17 17 7M8 7h9v9" /></svg>;
    case "rollup":
      return <svg {...p}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5M8 11h6M11 8v6" /></svg>;
    case "file":
      return <svg {...p}><path d="m21 11-8.5 8.5a6 6 0 0 1-8.5-8.5L12.5 2.5a4 4 0 0 1 5.7 5.7L9.6 16.8a2 2 0 0 1-2.8-2.8L15 6" /></svg>;
    default:
      return <svg {...p}><path d="M4 6h16M4 12h16M4 18h10" /></svg>;
  }
}
