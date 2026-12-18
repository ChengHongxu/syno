import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import styles from "./FilterPanel.module.css";
import { StatusPill, Tag, TypeIcon, formatDate, tagColor, type PropType } from "./PropertyCells.tsx";
import { getOptionLabels, type OptionItem, type SavedViewFilterRule, type SavedViewSpec } from "./optionUtils.ts";

/* ============================== 规则模型与查询 ============================== */

export type FilterOp =
  | "eq"
  | "neq"
  | "contains"
  | "notContains"
  | "empty"
  | "notEmpty"
  | "gt"
  | "lt"
  | "gte"
  | "lte"
  | "in"
  | "not_in";

export type FilterCombinator = "and" | "or";

export const VALID_FILTER_OPS = new Set<string>([
  "eq",
  "neq",
  "contains",
  "notContains",
  "empty",
  "notEmpty",
  "gt",
  "lt",
  "gte",
  "lte",
  "in",
  "not_in",
]);

export const RELATIVE_DATE_PRESETS = [
  { value: "$today", label: "今天" },
  { value: "$past_7_days", label: "过去 7 天" },
  { value: "$next_7_days", label: "未来 7 天" },
  { value: "$this_month", label: "本月" },
] as const;

export function relativeDateLabel(value: string): string | null {
  return RELATIVE_DATE_PRESETS.find((p) => p.value === value)?.label ?? null;
}

export interface FilterRule {
  /** 本地 id，用作 React key 和「当前打开的 chip」 */
  id: string;
  field: string;
  op: FilterOp;
  value: string;
}

function toUiFilterRule(raw: SavedViewFilterRule, fallbackId: string): FilterRule | null {
  if (!raw || typeof raw.field !== "string" || typeof raw.op !== "string") return null;
  const op = VALID_FILTER_OPS.has(raw.op) ? (raw.op as FilterOp) : null;
  if (!op) return null;
  let value = "";
  if (Array.isArray(raw.value)) {
    value = raw.value.map(String).join(",");
  } else if (raw.value !== undefined && raw.value !== null) {
    value = String(raw.value);
  }
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : fallbackId,
    field: raw.field,
    op,
    value,
  };
}

export function extractFiltersFromView(v: SavedViewSpec): {
  filters: FilterRule[];
  combinator: FilterCombinator;
} {
  if (v.filterGroup && Array.isArray(v.filterGroup.rules) && v.filterGroup.rules.length > 0) {
    const out: FilterRule[] = [];
    v.filterGroup.rules.forEach((item, idx) => {
      if ("field" in item) {
        const parsed = toUiFilterRule(item, `vf_${v.id}_${idx}`);
        if (parsed) out.push(parsed);
      }
    });
    return { filters: out, combinator: v.filterGroup.combinator };
  }
  if (Array.isArray(v.filters) && v.filters.length > 0) {
    const out: FilterRule[] = [];
    v.filters.forEach((item, idx) => {
      const parsed = toUiFilterRule(item, `vf_${v.id}_${idx}`);
      if (parsed) out.push(parsed);
    });
    return { filters: out, combinator: "and" };
  }
  return { filters: [], combinator: "and" };
}

export interface SortRule {
  field: string;
  dir: "asc" | "desc";
}

export interface FieldLike {
  id: string;
  name: string;
  type: string;
  options?: OptionItem[];
  hidden?: boolean;
}

export const OP_LABEL: Record<FilterOp, string> = {
  contains: "包含",
  notContains: "不包含",
  eq: "是",
  neq: "不是",
  gt: "晚于",
  lt: "早于",
  gte: "不早于",
  lte: "不晚于",
  in: "属于",
  not_in: "不属于",
  empty: "为空",
  notEmpty: "不为空",
};

/** 数字/公式字段的比较运算符和日期的晚于/早于是同一个 op，只是文案不同 */
function opLabel(op: FilterOp, type: string): string {
  if (type === "number" || type === "formula" || type === "rollup") {
    if (op === "gt") return "大于";
    if (op === "lt") return "小于";
    if (op === "gte") return "大于等于";
    if (op === "lte") return "小于等于";
    if (op === "eq") return "等于";
    if (op === "neq") return "不等于";
  }
  return OP_LABEL[op];
}

function isDateLikeType(type: string): boolean {
  return type === "date" || type === "createdTime" || type === "lastEditedTime";
}

/** 每种字段类型能用的条件。和服务端 matchesFilter 的语义对齐 */
export function opsFor(type: string): FilterOp[] {
  switch (type) {
    case "number":
      return ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "notEmpty"];
    case "date":
    case "createdTime":
    case "lastEditedTime":
      return ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "notEmpty"];
    case "select":
    case "status":
      return ["eq", "neq", "in", "not_in", "empty", "notEmpty"];
    case "multiSelect":
      return ["contains", "notContains", "in", "not_in", "empty", "notEmpty"];
    case "checkbox":
      return ["eq"];
    case "formula":
    case "rollup":
      return ["contains", "notContains", "eq", "neq", "gt", "gte", "lt", "lte", "empty", "notEmpty"];
    default:
      return ["contains", "notContains", "eq", "neq", "empty", "notEmpty"];
  }
}

/** 不需要值的条件 */
export function needsValue(op: FilterOp): boolean {
  return op !== "empty" && op !== "notEmpty";
}

/** 能拿来筛选 / 排序的字段：支持公式、汇总与系统元数据列，仅排除无标量值的附件列 */
export function usableFields<T extends FieldLike>(fields: T[]): T[] {
  return fields.filter((f) => f.type !== "file");
}

/**
 * 发给服务端的筛选条件。值没填的条件不发 —— 用户刚加一条还没选值时，
 * 「包含空串」会命中所有记录，看起来像筛选失效（11：无值 chip 不过滤）。
 * 数字字段把值转成 number，勾选字段转成布尔，in / not_in 拆分为字符串数组，其余原样给字符串。
 */
export function toQueryFilters(rules: FilterRule[], fields: FieldLike[]) {
  const out: { field: string; op: FilterOp; value?: unknown }[] = [];
  for (const r of rules) {
    const f = fields.find((x) => x.id === r.field);
    if (!f) continue;
    if (!needsValue(r.op)) {
      out.push({ field: r.field, op: r.op });
      continue;
    }
    if (r.value === "") continue;
    if (r.op === "in" || r.op === "not_in") {
      const items = r.value.split(",").map((s) => s.trim()).filter(Boolean);
      if (items.length === 0) continue;
      out.push({ field: r.field, op: r.op, value: items });
    } else if (f.type === "number") {
      const n = Number(r.value);
      if (!Number.isFinite(n)) continue;
      out.push({ field: r.field, op: r.op, value: n });
    } else if (f.type === "checkbox") {
      out.push({ field: r.field, op: r.op, value: r.value === "true" });
    } else {
      out.push({ field: r.field, op: r.op, value: r.value });
    }
  }
  return out;
}

export type QueryFilters = ReturnType<typeof toQueryFilters>;

/** 构造发往 collection.query 的筛选参数：AND 走扁平 filters（向后兼容），OR 走嵌套 filterGroup */
export function buildFilterQueryParams(
  queryFilters: QueryFilters,
  combinator: FilterCombinator = "and",
  fixedFilters?: QueryFilters,
) {
  const group = combinator === "or" && queryFilters.length > 1 ? { combinator: "or", rules: queryFilters } : undefined;
  if (fixedFilters?.length) {
    return { filterGroup: { combinator: "and", rules: [...fixedFilters, ...(group ? [group] : queryFilters)] } };
  }
  if (group) return { filterGroup: group };
  return queryFilters.length ? { filters: queryFilters } : {};
}

/** 规则是否真的在过滤（有值，或者是「为空 / 不为空」） */
export function isActive(rule: FilterRule, fields: FieldLike[]): boolean {
  return toQueryFilters([rule], fields).length > 0;
}

let seq = 0;
/** id 带时间戳：规则存在 localStorage 里，刷新后计数器归零，单靠序号会撞 key */
function ruleId(): string {
  return `r${Date.now().toString(36)}${++seq}`;
}

export function newRule(fields: FieldLike[], fieldId?: string): FilterRule | null {
  const pool = usableFields(fields);
  const f = (fieldId ? pool.find((x) => x.id === fieldId) : pool[0]) ?? null;
  if (!f) return null;
  const op = opsFor(f.type)[0]!;
  return { id: ruleId(), field: f.id, op, value: f.type === "checkbox" ? "true" : "" };
}

/**
 * 规则 → 查询条件，带 250ms 防抖：文本条件逐字输入时不该每个字打一次请求。
 * 字段第一次到手时立即换算，不等防抖 —— 刷新后条件还在，但第一次查询时还不知道
 * 字段类型，晚 250ms 会先闪一下没筛过的全部记录。
 */
export function useQueryFilters(rules: FilterRule[], fields: FieldLike[]): QueryFilters {
  const [q, setQ] = useState<QueryFilters>(() => toQueryFilters(rules, fields));
  const known = useRef(fields.length > 0);
  useEffect(() => {
    const apply = () => {
      const next = toQueryFilters(rules, fields);
      setQ((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    if (!known.current && fields.length > 0) {
      known.current = true;
      apply();
      return;
    }
    if (rules.length === 0) {
      apply();
      return;
    }
    const t = window.setTimeout(apply, 250);
    return () => window.clearTimeout(t);
  }, [rules, fields]);
  return q;
}

/* ============================== 弹层外壳 ============================== */

/**
 * 条件条和工具栏共用的弹层：点外面或 Esc 关闭。
 * 点打开它的那个按钮（data-pop-anchor 相同）不在这里关，交给按钮自己切换，
 * 否则 pointerdown 先关、click 又开，按钮就关不掉了。
 */
function Popover({ anchorKey, align = "left", className, label, onClose, children }: {
  anchorKey: string;
  align?: "left" | "right";
  className?: string;
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t)) return;
      if (t.closest(`[data-pop-anchor="${anchorKey}"]`)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [anchorKey, onClose]);
  return (
    <div ref={ref} className={`${styles.popover} ${className ?? ""}`} data-align={align} role="dialog" aria-label={label}>
      {children}
    </div>
  );
}

/* ============================== 属性选择器（D-40） ============================== */

/**
 * 11：290 宽，顶部 28 高搜索框，选项 28 高带类型图标，首项默认高亮，↑↓ Enter 选择。
 */
export function PropertyPicker({ anchorKey, align, fields, placeholder, label, onPick, onClose }: {
  anchorKey: string;
  align?: "left" | "right";
  fields: FieldLike[];
  placeholder: string;
  label: string;
  onPick: (fieldId: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? fields.filter((f) => f.name.toLowerCase().includes(s)) : fields;
  }, [fields, q]);
  const cur = Math.min(active, Math.max(0, list.length - 1));

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(list.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") {
      e.preventDefault();
      const f = list[cur];
      if (f) onPick(f.id);
    }
  }

  return (
    <Popover anchorKey={anchorKey} align={align} className={styles.picker} label={label} onClose={onClose}>
      <div className={styles.searchRow}>
        <input
          className={styles.search}
          value={q}
          onChange={(e) => { setQ(e.target.value); setActive(0); }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label={placeholder}
          autoFocus
        />
      </div>
      <div className={styles.options} role="listbox" aria-label={label}>
        {list.length === 0 ? (
          <p className={styles.noMatch}>没有匹配的属性</p>
        ) : list.map((f, i) => (
          <button
            key={f.id}
            type="button"
            role="option"
            aria-selected={i === cur}
            className={styles.option}
            data-active={i === cur || undefined}
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(f.id)}
          >
            <TypeIcon type={f.type as PropType} className={styles.optionIcon} />
            <span className={styles.optionText}>{f.name}</span>
          </button>
        ))}
      </div>
    </Popover>
  );
}

/* ============================== 条件条（D-39） ============================== */

/** 条件条上当前打开的弹层 */
export type BarPop =
  | { kind: "filter"; id: string }
  | { kind: "sort" }
  | { kind: "addFilter" }
  | null;

/**
 * 视图 tab 下方 44 高的条件条（11 / 拍板#9）：
 * 排序 chip 在前，竖线分隔，再是每条筛选一个 chip，最后灰色「+ 筛选」。
 * 有值的 chip 是蓝色胶囊；还没填值的筛选是灰色，只显示属性名，也不过滤。
 */
export function ConditionBar({
  fields,
  filters,
  filterCombinator = "and",
  sorts,
  onFilters,
  onFilterCombinator,
  onSorts,
  pop,
  setPop,
}: {
  fields: FieldLike[];
  filters: FilterRule[];
  filterCombinator?: FilterCombinator;
  sorts: SortRule[];
  onFilters: (next: FilterRule[]) => void;
  onFilterCombinator?: (next: FilterCombinator) => void;
  onSorts: (next: SortRule[]) => void;
  pop: BarPop;
  setPop: (p: BarPop) => void;
}) {
  const close = () => setPop(null);
  const usable = usableFields(fields);
  const sortField = sorts.length === 1 ? fields.find((f) => f.id === sorts[0]!.field) : undefined;
  const showCombinator = Boolean(onFilterCombinator) && (filters.length >= 2 || filterCombinator === "or");

  return (
    <div className={styles.bar} role="toolbar" aria-label="筛选与排序条件">
      {sorts.length > 0 && (
        <span className={styles.anchor}>
          <button
            type="button"
            className={styles.chip}
            data-tone="on"
            data-open={pop?.kind === "sort" || undefined}
            data-pop-anchor="sort-chip"
            aria-haspopup="dialog"
            aria-expanded={pop?.kind === "sort"}
            onClick={() => setPop(pop?.kind === "sort" ? null : { kind: "sort" })}
          >
            <ArrowIcon dir={sorts[0]!.dir} />
            <span className={styles.chipName}>{sortField ? sortField.name : `${sorts.length} 个排序`}</span>
            <ChevronIcon />
          </button>
          {pop?.kind === "sort" && (
            <SortPopover anchorKey="sort-chip" fields={usable} sorts={sorts} onChange={onSorts} onClose={close} />
          )}
        </span>
      )}
      {sorts.length > 0 && <span className={styles.divider} aria-hidden />}
      {showCombinator && onFilterCombinator && (
        <button
          type="button"
          className={styles.combinatorBtn}
          data-combinator={filterCombinator}
          data-testid="filter-combinator-toggle"
          title="点击切换多条件组合关系（且 / 或）"
          aria-label={`筛选组合逻辑：${filterCombinator === "or" ? "满足任一条件（或）" : "满足全部条件（且）"}`}
          onClick={() => onFilterCombinator(filterCombinator === "and" ? "or" : "and")}
        >
          {filterCombinator === "or" ? "或 (OR)" : "且 (AND)"}
        </button>
      )}
      {filters.map((r) => {
        const f = fields.find((x) => x.id === r.field);
        if (!f) return null;
        const on = isActive(r, fields);
        const open = pop?.kind === "filter" && pop.id === r.id;
        const key = `filter-${r.id}`;
        return (
          <span key={r.id} className={styles.anchor}>
            <button
              type="button"
              className={styles.chip}
              data-tone={on ? "on" : "off"}
              data-open={open || undefined}
              data-pop-anchor={key}
              aria-haspopup="dialog"
              aria-expanded={open}
              onClick={() => setPop(open ? null : { kind: "filter", id: r.id })}
            >
              <TypeIcon type={f.type as PropType} className={styles.chipIcon} />
              <span className={styles.chipName}>{f.name}</span>
              {on && <span className={styles.chipValue}>: {describe(r, f)}</span>}
              <ChevronIcon />
            </button>
            {open && (
              <FilterChipPopover
                anchorKey={key}
                field={f}
                rule={r}
                onChange={(patch) => onFilters(filters.map((x) => (x.id === r.id ? { ...x, ...patch } : x)))}
                onRemove={() => { onFilters(filters.filter((x) => x.id !== r.id)); close(); }}
                onClose={close}
              />
            )}
          </span>
        );
      })}
      <span className={styles.anchor}>
        <button
          type="button"
          className={styles.addFilter}
          data-pop-anchor="add-filter"
          aria-haspopup="dialog"
          aria-expanded={pop?.kind === "addFilter"}
          disabled={usable.length === 0}
          onClick={() => setPop(pop?.kind === "addFilter" ? null : { kind: "addFilter" })}
        >
          <PlusIcon />
          <span>筛选</span>
        </button>
        {pop?.kind === "addFilter" && (
          <PropertyPicker
            anchorKey="add-filter"
            fields={usable}
            placeholder="筛选方式…"
            label="选择筛选属性"
            onClose={close}
            onPick={(id) => {
              const r = newRule(fields, id);
              if (!r) return;
              onFilters([...filters, r]);
              setPop({ kind: "filter", id: r.id });
            }}
          />
        )}
      </span>
    </div>
  );
}

/** chip 上的值：默认条件（如单选「是」）只显示值，其它条件带上条件词 */
function describe(r: FilterRule, f: FieldLike): string {
  if (!needsValue(r.op)) return opLabel(r.op, f.type);
  if (f.type === "checkbox") return r.value === "true" ? "已勾选" : "未勾选";
  if (r.op === "in" || r.op === "not_in") {
    const items = r.value.split(",").map((s) => s.trim()).filter(Boolean);
    return `${opLabel(r.op, f.type)} ${items.join("、")}`;
  }
  const relLabel = isDateLikeType(f.type) ? relativeDateLabel(r.value) : null;
  const v = relLabel ?? (isDateLikeType(f.type) ? formatDate(r.value) || r.value : r.value);
  return r.op === opsFor(f.type)[0] ? v : `${opLabel(r.op, f.type)} ${v}`;
}

/* ------------------------------ 筛选 chip 弹层 ------------------------------ */

function FilterChipPopover({ anchorKey, field, rule, onChange, onRemove, onClose }: {
  anchorKey: string;
  field: FieldLike;
  rule: FilterRule;
  onChange: (patch: Partial<FilterRule>) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const ops = opsFor(field.type);
  const options = field.type === "checkbox" ? ["true", "false"] : getOptionLabels(field.options);
  const isOptionList =
    field.type === "select" ||
    field.type === "multiSelect" ||
    field.type === "status" ||
    field.type === "checkbox";
  const isMultiOp = rule.op === "in" || rule.op === "not_in";
  const selectedSet = useMemo(
    () =>
      new Set(
        isMultiOp
          ? rule.value.split(",").map((s) => s.trim()).filter(Boolean)
          : rule.value
            ? [rule.value]
            : [],
      ),
    [isMultiOp, rule.value],
  );
  const showDateQuickPicks = isDateLikeType(field.type);

  return (
    <Popover anchorKey={anchorKey} className={styles.chipPop} label={`筛选：${field.name}`} onClose={onClose}>
      <div className={styles.popHead}>
        <span className={styles.popField}>{field.name}</span>
        {ops.length > 1 ? (
          <select
            className={styles.opSelect}
            value={rule.op}
            onChange={(e) => onChange({ op: e.target.value as FilterOp })}
            aria-label="条件"
          >
            {ops.map((op) => <option key={op} value={op}>{opLabel(op, field.type)}</option>)}
          </select>
        ) : (
          <span className={styles.opText}>{opLabel(rule.op, field.type)}</span>
        )}
        <span className={styles.popSpacer} />
        <span className={styles.anchor}>
          <button
            type="button"
            className={styles.moreBtn}
            onClick={() => setMenu((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menu}
            aria-label="更多操作"
            title="更多操作"
          >
            <DotsIcon />
          </button>
          {menu && (
            <div className={styles.menu} role="menu">
              <button type="button" role="menuitem" className={styles.menuItem} data-danger onClick={onRemove}>
                <TrashIcon />
                <span>删除筛选</span>
              </button>
            </div>
          )}
        </span>
      </div>
      {needsValue(rule.op) && (isOptionList ? (
        <div className={styles.valueList} role="listbox" aria-multiselectable={isMultiOp || undefined} aria-label="值">
          {options.length === 0 && <p className={styles.noMatch}>这个字段还没有选项</p>}
          {options.map((o) => {
            const checked = selectedSet.has(o);
            return (
              <button
                key={o}
                type="button"
                role="option"
                aria-selected={checked}
                className={styles.valueOption}
                onClick={() => {
                  if (isMultiOp) {
                    const next = new Set(selectedSet);
                    if (checked) next.delete(o);
                    else next.add(o);
                    onChange({ value: [...next].join(",") });
                  } else {
                    onChange({ value: checked ? "" : o });
                  }
                }}
              >
                <span className={styles.check} data-checked={checked || undefined} aria-hidden>
                  {checked && <CheckIcon />}
                </span>
                {field.type === "checkbox" ? (
                  <span className={styles.optionText}>{o === "true" ? "已勾选" : "未勾选"}</span>
                ) : field.type === "status" ? (
                  <StatusPill color={tagColor(field.options, o, true)} size="sm">{o}</StatusPill>
                ) : (
                  <Tag color={tagColor(field.options, o)}>{o}</Tag>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <div className={styles.valueRow}>
          {showDateQuickPicks && (
            <div className={styles.quickPickRow} role="group" aria-label="相对日期快捷选项">
              {RELATIVE_DATE_PRESETS.map((preset) => {
                const active = rule.value === preset.value;
                return (
                  <button
                    key={preset.value}
                    type="button"
                    className={styles.quickPickBtn}
                    data-active={active || undefined}
                    onClick={() => onChange({ value: active ? "" : preset.value })}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          )}
          <input
            className={styles.search}
            type={field.type === "number" ? "number" : "text"}
            value={rule.value}
            onChange={(e) => onChange({ value: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter") onClose(); }}
            placeholder={showDateQuickPicks ? "YYYY-MM-DD 或点上方快捷日期…" : "输入值…"}
            aria-label="值"
            autoFocus
          />
        </div>
      ))}
    </Popover>
  );
}

/* ------------------------------ 排序弹层 ------------------------------ */

/**
 * 11：322 宽，每条排序一行「属性 ⌄」「升序 / 降序 ⌄」×，
 * 底部「添加排序」「删除排序」。拖动调整优先级（⋮⋮）属于自绘拖拽，不做。
 */
function SortPopover({ anchorKey, fields, sorts, onChange, onClose }: {
  anchorKey: string;
  fields: FieldLike[];
  sorts: SortRule[];
  onChange: (next: SortRule[]) => void;
  onClose: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const taken = new Set(sorts.map((s) => s.field));
  const free = fields.filter((f) => !taken.has(f.id));

  return (
    <Popover anchorKey={anchorKey} className={styles.sortPop} label="排序" onClose={onClose}>
      <ul className={styles.sortRows}>
        {sorts.map((s, i) => (
          <li key={s.field} className={styles.sortRow}>
            <select
              className={styles.dropdown}
              value={s.field}
              onChange={(e) => onChange(sorts.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)))}
              aria-label="排序属性"
            >
              {fields.filter((f) => f.id === s.field || !taken.has(f.id)).map((f) => (
                <option key={f.id} value={f.id}>{f.name}</option>
              ))}
            </select>
            <select
              className={styles.dropdown}
              value={s.dir}
              onChange={(e) => onChange(sorts.map((x, j) => (j === i ? { ...x, dir: e.target.value as SortRule["dir"] } : x)))}
              aria-label="排序方向"
            >
              <option value="asc">升序</option>
              <option value="desc">降序</option>
            </select>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => {
                const next = sorts.filter((_, j) => j !== i);
                onChange(next);
                if (next.length === 0) onClose();
              }}
              aria-label="删除这条排序"
              title="删除这条排序"
            >
              <XIcon />
            </button>
          </li>
        ))}
      </ul>
      <div className={styles.popFoot}>
        <span className={styles.anchor}>
          <button
            type="button"
            className={styles.footBtn}
            disabled={free.length === 0}
            onClick={() => setPicking((v) => !v)}
            data-pop-anchor="sort-add"
          >
            <PlusIcon />
            <span>添加排序</span>
          </button>
          {picking && (
            <PropertyPicker
              anchorKey="sort-add"
              fields={free}
              placeholder="排序方式…"
              label="选择排序属性"
              onClose={() => setPicking(false)}
              onPick={(id) => { onChange([...sorts, { field: id, dir: "asc" }]); setPicking(false); }}
            />
          )}
        </span>
        <button type="button" className={styles.footBtn} onClick={() => { onChange([]); onClose(); }}>
          <TrashIcon />
          <span>删除排序</span>
        </button>
      </div>
    </Popover>
  );
}

/* ============================== 图标 ============================== */

const ICON = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export function FilterIcon() {
  return <svg {...ICON} width={16} height={16}><path d="M3 5h18M6 12h12M10 19h4" /></svg>;
}

export function SortIcon() {
  return <svg {...ICON} width={16} height={16}><path d="m3 8 4-4 4 4M7 4v16M21 16l-4 4-4-4M17 20V4" /></svg>;
}

function ArrowIcon({ dir }: { dir: SortRule["dir"] }) {
  return (
    <svg {...ICON} width={14} height={14} className={styles.chipIcon}>
      {dir === "asc" ? <path d="M12 19V5M5 12l7-7 7 7" /> : <path d="M12 5v14M19 12l-7 7-7-7" />}
    </svg>
  );
}

function ChevronIcon() {
  return <svg {...ICON} width={12} height={12} className={styles.chevron}><path d="m6 9 6 6 6-6" /></svg>;
}

function PlusIcon() {
  return <svg {...ICON} width={16} height={16}><path d="M12 5v14M5 12h14" /></svg>;
}

function DotsIcon() {
  return <svg {...ICON} width={16} height={16}><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></svg>;
}

function XIcon() {
  return <svg {...ICON} width={16} height={16}><path d="M18 6 6 18M6 6l12 12" /></svg>;
}

function TrashIcon() {
  return <svg {...ICON} width={16} height={16}><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" /></svg>;
}

function CheckIcon() {
  return <svg {...ICON} width={12} height={12} strokeWidth={3}><path d="m5 12 5 5 9-10" /></svg>;
}
