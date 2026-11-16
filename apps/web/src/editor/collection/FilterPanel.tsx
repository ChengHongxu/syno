import { useEffect, useRef } from "react";
import styles from "./FilterPanel.module.css";
import { XIcon } from "../../components/icons.tsx";

export type FilterOp = "eq" | "neq" | "contains" | "notContains" | "empty" | "notEmpty" | "gt" | "lt";

export interface FilterRule {
  /** 本地 id，只用作 React key */
  id: string;
  field: string;
  op: FilterOp;
  value: string;
}

interface FieldLike {
  id: string;
  name: string;
  type: string;
  options?: string[];
}

const OP_LABEL: Record<FilterOp, string> = {
  contains: "包含",
  notContains: "不包含",
  eq: "等于",
  neq: "不等于",
  gt: "大于",
  lt: "小于",
  empty: "为空",
  notEmpty: "不为空",
};

/** 每种字段类型能用的条件。和服务端 matchesFilter 的语义对齐 */
export function opsFor(type: string): FilterOp[] {
  switch (type) {
    case "number":
      return ["eq", "neq", "gt", "lt", "empty", "notEmpty"];
    case "date":
      return ["gt", "lt", "empty", "notEmpty"];
    case "select":
      return ["eq", "neq", "empty", "notEmpty"];
    case "multiSelect":
      return ["contains", "notContains", "empty", "notEmpty"];
    case "checkbox":
      return ["eq"];
    default:
      return ["contains", "notContains", "eq", "empty", "notEmpty"];
  }
}

/** 不需要值的条件 */
export function needsValue(op: FilterOp): boolean {
  return op !== "empty" && op !== "notEmpty";
}

/**
 * 发给服务端的筛选条件。值没填的条件不发 —— 用户刚加一行还没选值时，
 * 「包含空串」会命中所有记录，看起来像筛选失效。
 * 数字字段把值转成 number，勾选字段转成布尔，其余原样给字符串。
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
    if (f.type === "number") {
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

let seq = 0;
export function newRule(fields: FieldLike[]): FilterRule | null {
  const f = fields.find((x) => x.type !== "file" && x.type !== "formula") ?? fields[0];
  if (!f) return null;
  const op = opsFor(f.type)[0]!;
  return { id: `r${++seq}`, field: f.id, op, value: f.type === "checkbox" ? "true" : "" };
}

interface Props {
  fields: FieldLike[];
  rules: FilterRule[];
  onChange: (rules: FilterRule[]) => void;
  onClose: () => void;
}

/**
 * 筛选面板：多条件之间是「且」。
 *
 * 只做 AND：服务端 collection.query 的 filters 是逐条收窄的。OR 要改查询语义
 * （条件组），在没有保存视图之前，单层 AND 已经够列出「所有待办」「本周到期」。
 */
export function FilterPanel({ fields, rules, onChange, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const usable = fields.filter((f) => f.type !== "file" && f.type !== "formula");

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      // 点「筛选」按钮本身由按钮的 onClick 负责开关，这里不抢
      if (ref.current?.contains(t) || t.closest("[data-filter-toggle]")) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  function update(id: string, patch: Partial<FilterRule>) {
    onChange(rules.map((r) => {
      if (r.id !== id) return r;
      const next = { ...r, ...patch };
      // 换字段后旧条件可能不适用（文本的「包含」到日期上没意义），回到该类型的第一个
      if (patch.field) {
        const f = fields.find((x) => x.id === patch.field);
        const ops = opsFor(f?.type ?? "text");
        if (!ops.includes(next.op)) next.op = ops[0]!;
        next.value = f?.type === "checkbox" ? "true" : "";
      }
      return next;
    }));
  }

  function add() {
    const r = newRule(usable);
    if (r) onChange([...rules, r]);
  }

  return (
    <div ref={ref} className={styles.panel} role="dialog" aria-label="筛选条件">
      {rules.length === 0 ? (
        <p className={styles.empty}>还没有条件。添加一条，只显示符合的记录。</p>
      ) : (
        <ul className={styles.rules}>
          {rules.map((r, i) => {
            const f = fields.find((x) => x.id === r.field);
            const type = f?.type ?? "text";
            return (
              <li key={r.id} className={styles.rule} data-filter-rule>
                <span className={styles.join}>{i === 0 ? "当" : "且"}</span>
                <select
                  className={styles.control}
                  value={r.field}
                  onChange={(e) => update(r.id, { field: e.target.value })}
                  aria-label="字段"
                >
                  {usable.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
                <select
                  className={styles.control}
                  value={r.op}
                  onChange={(e) => update(r.id, { op: e.target.value as FilterOp })}
                  aria-label="条件"
                >
                  {opsFor(type).map((op) => <option key={op} value={op}>{OP_LABEL[op]}</option>)}
                </select>
                {needsValue(r.op) && (
                  <ValueInput type={type} options={f?.options} value={r.value} onChange={(v) => update(r.id, { value: v })} />
                )}
                <button
                  className={styles.remove}
                  onClick={() => onChange(rules.filter((x) => x.id !== r.id))}
                  aria-label="删除这条条件"
                  title="删除这条条件"
                >
                  <XIcon />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className={styles.footer}>
        <button className={styles.add} onClick={add} disabled={usable.length === 0}>＋ 添加条件</button>
        {rules.length > 0 && (
          <button className={styles.clear} onClick={() => onChange([])}>清除全部</button>
        )}
      </div>
    </div>
  );
}

function ValueInput({
  type,
  options,
  value,
  onChange,
}: {
  type: string;
  options?: string[];
  value: string;
  onChange: (v: string) => void;
}) {
  if (type === "select" || type === "multiSelect") {
    return (
      <select className={styles.control} value={value} onChange={(e) => onChange(e.target.value)} aria-label="值">
        <option value="">选择…</option>
        {(options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (type === "checkbox") {
    return (
      <select className={styles.control} value={value} onChange={(e) => onChange(e.target.value)} aria-label="值">
        <option value="true">已勾选</option>
        <option value="false">未勾选</option>
      </select>
    );
  }
  return (
    <input
      className={styles.control}
      type={type === "number" ? "number" : type === "date" ? "date" : "text"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={type === "date" ? "" : "输入值"}
      aria-label="值"
    />
  );
}
