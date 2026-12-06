/**
 * 集合（collection）与记录（record）。
 *
 * 结构约定见 docs/02-architecture.md §3.3：
 *   collection.props.schema = { fields: [{ id, name, type, options? }] }
 *   record 是 type='record' 的 node，parent_id 指向 collection，
 *   props 就是字段值（JSONB）。
 *
 * 三条规矩：
 * 1. 字段值一律按 schema 校验后再落库。坏数据进 JSONB 之后，
 *    表格视图就只能靠猜来渲染，而且没法批量修。
 * 2. 只接受 schema 里存在的字段。多余的键静默丢弃是更糟的选择 ——
 *    调用方会以为自己写进去了。这里显式报错。
 * 3. 读取走游标（sort_key），一次只给一页。10 万行以内靠表达式索引
 *    够用；全量读回客户端是另一种形式的故障。
 */
import { AppError, keyBetween, ulid } from "@syno/shared";
import { normalizeTree, treeText } from "@syno/blocks";
import { markdownToInput } from "@syno/editor";
import { z } from "zod";
import type { NodeRow } from "@syno/db";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { syncNodeLinks, syncRecordRelationEdges } from "../links.js";
import { nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import { hasNodesPlainTextColumn } from "../plain-text.js";
import { toNodeView, type NodeView } from "./nodes.js";

export const FIELD_TYPES = [
  "text",
  "number",
  "select",
  "multiSelect",
  "status",
  "date",
  "person",
  "checkbox",
  "url",
  "formula",
  "relation",
  "rollup",
  "file",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const STATUS_GROUPS = ["todo", "in_progress", "complete"] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number];

export const OptionItemSchema = z.union([
  z.string().min(1).max(64),
  z.object({
    label: z.string().min(1).max(64),
    color: z.string().max(32).optional(),
    group: z.enum(STATUS_GROUPS).optional(),
  }),
]);
export type OptionItem = z.infer<typeof OptionItemSchema>;

export interface NormalizedOptionItem {
  label: string;
  color?: string;
  group?: StatusGroup;
}

export const DEFAULT_STATUS_OPTIONS: OptionItem[] = [
  { label: "未开始", color: "gray", group: "todo" },
  { label: "进行中", color: "blue", group: "in_progress" },
  { label: "已完成", color: "green", group: "complete" },
];

export function getOptionLabel(opt: OptionItem): string {
  return typeof opt === "string" ? opt : opt.label;
}

export function getOptionLabels(options?: readonly OptionItem[]): string[] {
  if (!options) return [];
  return options.map(getOptionLabel);
}

export function normalizeOptionItem(opt: OptionItem): NormalizedOptionItem {
  if (typeof opt === "string") return { label: opt };
  return {
    label: opt.label,
    ...(opt.color !== undefined ? { color: opt.color } : {}),
    ...(opt.group !== undefined ? { group: opt.group } : {}),
  };
}

export interface DateFieldValue {
  start: string;
  end?: string | null;
  includeTime?: boolean;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const DATE_LIKE_RE = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/;

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeDateString(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  const dateOnly = DATE_ONLY_RE.exec(s);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    return isValidCalendarDate(y, m, d) ? s : null;
  }

  const localDt = LOCAL_DATETIME_RE.exec(s);
  if (localDt) {
    const y = Number(localDt[1]);
    const m = Number(localDt[2]);
    const d = Number(localDt[3]);
    const hh = Number(localDt[4]);
    const mm = Number(localDt[5]);
    const ss = localDt[6] !== undefined ? Number(localDt[6]) : 0;
    if (!isValidCalendarDate(y, m, d)) return null;
    if (hh > 23 || mm > 59 || ss > 59) return null;
    return `${localDt[1]}-${localDt[2]}-${localDt[3]}T${localDt[4]}:${localDt[5]}${localDt[6] !== undefined ? `:${localDt[6]}` : ""}`;
  }

  if (/^-?\d+(\.\d+)?$/.test(s)) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString();
}

function parseDateComparableMs(raw: string): number {
  const s = raw.trim();
  if (!s) return Number.NaN;
  const dateOnly = DATE_ONLY_RE.exec(s);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    return isValidCalendarDate(y, m, d) ? Date.UTC(y, m - 1, d, 0, 0, 0) : Number.NaN;
  }
  const localDt = LOCAL_DATETIME_RE.exec(s);
  if (localDt) {
    const y = Number(localDt[1]);
    const m = Number(localDt[2]);
    const d = Number(localDt[3]);
    const hh = Number(localDt[4]);
    const mm = Number(localDt[5]);
    const ss = localDt[6] !== undefined ? Number(localDt[6]) : 0;
    if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return Number.NaN;
    return Date.UTC(y, m - 1, d, hh, mm, ss);
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number.NaN;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : Number.NaN;
}

export function isDateFieldValue(val: unknown): val is DateFieldValue {
  return (
    typeof val === "object" &&
    val !== null &&
    !Array.isArray(val) &&
    typeof (val as Record<string, unknown>).start === "string"
  );
}

export function extractDateStart(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (isDateFieldValue(val)) {
    const trimmed = val.start.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function formatSingleDateDisplay(raw: string, includeTime?: boolean): string {
  const s = raw.trim();
  if (!s) return "";
  if (DATE_ONLY_RE.test(s)) return s;
  const local = LOCAL_DATETIME_RE.exec(s);
  if (local) {
    const datePart = `${local[1]}-${local[2]}-${local[3]}`;
    return includeTime === false ? datePart : `${datePart} ${local[4]}:${local[5]}`;
  }
  const isoMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (isoMatch) {
    const datePart = isoMatch[1]!;
    const hm = isoMatch[2]!;
    if (includeTime === false) return datePart;
    if (includeTime === true) return `${datePart} ${hm}`;
    return hm === "00:00" && (!isoMatch[3] || isoMatch[3] === "00") ? datePart : `${datePart} ${hm}`;
  }
  return s;
}

export function formatDateFieldValue(val: unknown): string {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "string") return formatSingleDateDisplay(val);
  if (isDateFieldValue(val)) {
    const startText = formatSingleDateDisplay(val.start, val.includeTime);
    if (!startText) return "";
    if (typeof val.end === "string" && val.end.trim()) {
      const endText = formatSingleDateDisplay(val.end, val.includeTime);
      if (endText) return `${startText} → ${endText}`;
    }
    return startText;
  }
  return String(val);
}

export const ROLLUP_FNS = ["count", "sum", "avg", "min", "max", "values", "checked"] as const;
export type RollupFn = (typeof ROLLUP_FNS)[number];

export const FieldSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  type: z.enum(FIELD_TYPES),
  options: z.array(OptionItemSchema).optional().describe("select / multiSelect / status 的可选值"),
  /** 计算公式（formula 字段专用）：prop("fieldId") 引用字段，支持四则运算、if / count / concat */
  formula: z.string().max(2000).optional(),
  /** 关联目标集合 id（relation 字段专用） */
  relationTarget: z.string().optional(),
  /** 汇总依赖的本集合 relation 字段 id（rollup 字段专用） */
  rollupRelation: z.string().optional(),
  /** 汇总读取的目标集合字段 id（rollup 字段专用，count 时可省略或填 title） */
  rollupTargetField: z.string().optional(),
  /** 汇总聚合函数（rollup 字段专用） */
  rollupFn: z.enum(ROLLUP_FNS).optional(),
  /** 隐藏的字段不出现在任何视图里，数据仍保留在记录中 */
  hidden: z.boolean().optional(),
  /** 敏感字段（如薪资、密钥、合同金额）：Agent 修改该列值或字段结构时自动抬升风险等级 */
  sensitive: z.boolean().optional().describe("敏感字段：Agent 修改该列值或结构时自动抬升风险等级"),
});

export type CollectionField = z.output<typeof FieldSchema>;
type Field = CollectionField;

export const RecordTemplateSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  values: z.record(z.string(), z.unknown()).default({}),
  bodyMarkdown: z.string().max(50_000).default(""),
});
export type RecordTemplate = z.output<typeof RecordTemplateSchema>;

export const CollectionSchemaSchema = z.object({
  fields: z.array(FieldSchema).max(100),
});
const SchemaSchema = CollectionSchemaSchema;

export interface RecordView {
  id: string;
  collectionId: string;
  title: string;
  props: Record<string, unknown>;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

function toRecordView(r: NodeRow): RecordView {
  return {
    id: r.id,
    collectionId: r.parent_id ?? "",
    title: r.title,
    props: r.props,
    createdBy: r.created_by,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at.toISOString(),
  };
}

async function loadCollectionRow(c: import("pg").PoolClient, collectionId: string): Promise<NodeRow> {
  const res = await c.query<NodeRow>("select * from nodes where id = $1 and deleted_at is null", [collectionId]);
  const row = res.rows[0];
  if (!row) throw new AppError("not_found", "集合不存在");
  if (row.type !== "collection") throw new AppError("bad_request", "目标节点不是集合");
  return row;
}

async function loadCollection(
  c: import("pg").PoolClient,
  collectionId: string,
): Promise<{ row: NodeRow; fields: Field[]; templates: RecordTemplate[] }> {
  const row = await loadCollectionRow(c, collectionId);
  const parsed = SchemaSchema.safeParse(row.props["schema"]);
  if (!parsed.success) {
    throw new AppError("bad_request", "集合缺少合法的字段定义（props.schema）", parsed.error.issues);
  }
  const tplParsed = z.array(RecordTemplateSchema).safeParse(row.props["templates"]);
  const templates = tplParsed.success ? tplParsed.data : [];
  return { row, fields: parsed.data.fields, templates };
}

/* --------------------------- 字段值校验 --------------------------- */

/**
 * 按字段类型规范化一个值。返回 undefined 表示「这一格是空的」。
 *
 * select / multiSelect 的值必须在 options 里 —— 允许任意字符串会让
 * 下拉筛选退化成一堆拼写变体（「进行中」「进行 中」「doing」）。
 */
export function normalizeFieldValue(field: Field, raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === "") return undefined;

  switch (field.type) {
    case "text":
    case "person":
      if (typeof raw !== "string") throw badValue(field, "应为字符串");
      return raw.slice(0, 5000);

    case "url": {
      if (typeof raw !== "string") throw badValue(field, "应为字符串");
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        throw badValue(field, "不是合法 URL");
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw badValue(field, "只接受 http/https 链接");
      }
      return raw;
    }

    case "number": {
      const n = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(n)) throw badValue(field, "应为有限数字");
      return n;
    }

    case "checkbox":
      if (typeof raw !== "boolean") throw badValue(field, "应为布尔值");
      return raw;

    case "date": {
      if (typeof raw === "string") {
        const normalized = normalizeDateString(raw);
        if (!normalized) throw badValue(field, "无法解析的日期");
        return normalized;
      }
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>;
        if (obj.start === null || obj.start === undefined || obj.start === "") {
          if (obj.end !== null && obj.end !== undefined && obj.end !== "") {
            throw badValue(field, "日期对象缺少 start 开始日期");
          }
          return undefined;
        }
        if (typeof obj.start !== "string") {
          throw badValue(field, "日期对象 start 应为日期字符串");
        }
        const start = normalizeDateString(obj.start);
        if (!start) throw badValue(field, "日期对象 start 无法解析");

        let end: string | undefined;
        if (obj.end !== undefined && obj.end !== null && obj.end !== "") {
          if (typeof obj.end !== "string") {
            throw badValue(field, "日期对象 end 应为日期字符串");
          }
          const normalizedEnd = normalizeDateString(obj.end);
          if (!normalizedEnd) throw badValue(field, "日期对象 end 无法解析");
          const startMs = parseDateComparableMs(start);
          const endMs = parseDateComparableMs(normalizedEnd);
          if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs < startMs) {
            throw badValue(field, "结束日期不能早于开始日期");
          }
          end = normalizedEnd;
        }

        if (obj.includeTime !== undefined && typeof obj.includeTime !== "boolean") {
          throw badValue(field, "日期对象 includeTime 应为布尔值");
        }
        const includeTime = obj.includeTime === true;
        const result: DateFieldValue = {
          start,
          ...(end ? { end } : {}),
          ...(includeTime ? { includeTime: true } : {}),
        };
        return result;
      }
      throw badValue(field, "应为日期字符串或日期区间对象");
    }

    case "select":
    case "status": {
      if (typeof raw !== "string") throw badValue(field, "应为字符串");
      assertOption(field, raw);
      return raw;
    }

    case "multiSelect": {
      if (!Array.isArray(raw)) throw badValue(field, "应为字符串数组");
      const out: string[] = [];
      for (const v of raw) {
        if (typeof v !== "string") throw badValue(field, "应为字符串数组");
        assertOption(field, v);
        if (!out.includes(v)) out.push(v); // 去重，保留首次顺序
      }
      return out;
    }

    case "file": {
      // 存的是 file id 数组，写入时只做形状校验；存在性与归属在 record 写入管线里补
      if (!Array.isArray(raw)) throw badValue(field, "应为文件 id 数组");
      if (raw.length > 20) throw badValue(field, "最多挂 20 个文件");
      const ids: string[] = [];
      for (const v of raw) {
        if (typeof v !== "string" || v === "") throw badValue(field, "文件项应为文件 id 字符串");
        if (!ids.includes(v)) ids.push(v);
      }
      return ids.length > 0 ? ids : undefined;
    }

    case "formula":
    case "rollup":
      throw new AppError("bad_request", `字段「${field.name}」是只读派生字段，不能直接写入`);

    case "relation": {
      if (typeof raw === "string") {
        const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
        const deduped = [...new Set(parts)];
        if (deduped.length === 0) return undefined;
        return deduped.length === 1 ? deduped[0] : deduped;
      }
      if (Array.isArray(raw)) {
        const ids: string[] = [];
        for (const v of raw) {
          if (typeof v !== "string") throw badValue(field, "关联项应为记录 id 字符串");
          const trimmed = v.trim();
          if (trimmed && !ids.includes(trimmed)) ids.push(trimmed);
        }
        if (ids.length === 0) return undefined;
        return ids.length === 1 ? ids[0] : ids;
      }
      throw badValue(field, "应为记录 id 字符串或字符串数组");
    }
  }
}

export function extractRelationIds(raw: unknown): string[] {
  if (typeof raw === "string") {
    return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  }
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}

/**
 * 计算单行记录上某个 rollup 汇总字段的值。
 */
export function computeRollupValue(
  fn: RollupFn,
  targets: Array<{ title: string; props: Record<string, unknown> }>,
  targetFieldId?: string,
): unknown {
  if (fn === "count") return targets.length;
  if (fn === "checked") {
    if (!targetFieldId) return 0;
    return targets.filter((t) => t.props[targetFieldId] === true).length;
  }
  const readVal = (t: { title: string; props: Record<string, unknown> }) =>
    !targetFieldId || targetFieldId === "title" ? t.title : t.props[targetFieldId];

  if (fn === "values") {
    const out: string[] = [];
    for (const t of targets) {
      const v = readVal(t);
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          const s = isDateFieldValue(item) ? formatDateFieldValue(item) : String(item).trim();
          if (s && !out.includes(s)) out.push(s);
        }
      } else {
        const s = isDateFieldValue(v) ? formatDateFieldValue(v) : String(v).trim();
        if (s && !out.includes(s)) out.push(s);
      }
    }
    return out.join(", ");
  }

  const nums: number[] = [];
  for (const t of targets) {
    const v = readVal(t);
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "object") continue;
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n)) nums.push(n);
  }
  if (fn === "sum") return Math.round(nums.reduce((a, b) => a + b, 0) * 10000) / 10000;
  if (nums.length > 0) {
    if (fn === "avg") return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100;
    if (fn === "min") return Math.min(...nums);
    if (fn === "max") return Math.max(...nums);
    return null;
  }
  if (fn === "min" || fn === "max") {
    const dates: Array<{ start: string; ms: number }> = [];
    for (const t of targets) {
      const v = readVal(t);
      const start = isDateFieldValue(v)
        ? extractDateStart(v)
        : typeof v === "string" && DATE_LIKE_RE.test(v.trim())
          ? v.trim()
          : null;
      if (!start) continue;
      const ms = parseDateComparableMs(start);
      if (Number.isFinite(ms)) dates.push({ start, ms });
    }
    if (dates.length === 0) return null;
    dates.sort((a, b) => a.ms - b.ms);
    return fn === "min" ? dates[0]!.start : dates[dates.length - 1]!.start;
  }
  return null;
}

function assertOption(field: Field, value: string): void {
  // 未定义 options 时：status 使用默认 3 阶段选项，select/multiSelect 不做枚举限制（自由标签场景）
  const allowed = field.options
    ? getOptionLabels(field.options)
    : field.type === "status"
      ? getOptionLabels(DEFAULT_STATUS_OPTIONS)
      : null;
  if (allowed && !allowed.includes(value)) {
    throw badValue(field, `不在可选值里：${value}`);
  }
}

function badValue(field: Field, reason: string): AppError {
  return new AppError("bad_request", `字段「${field.name}」${reason}`, { fieldId: field.id });
}

/** 校验整包字段值：未知键报错，空值删除，返回可直接落库的 props */
export function normalizeRecordProps(fields: Field[], input: Record<string, unknown>): Record<string, unknown> {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(input)) {
    const field = byId.get(key);
    if (!field) throw new AppError("bad_request", `字段 ${key} 不在集合定义里`);
    if (field.type === "formula" || field.type === "rollup") {
      throw new AppError("bad_request", `字段「${field.name}」是只读派生字段，不能直接写入`);
    }
    const value = normalizeFieldValue(field, raw);
    if (value !== undefined) out[key] = value;
  }
  return out;
}


/* ───────────────────── formula 计算引擎（单记录） ───────────────────── */

type PropGetter = (fieldId: string) => unknown;

/**
 * 把 formula 字符串对一条记录求值。
 *
 * 支持的语法（大小写不限）：
 *   prop("fieldId")          读取字段值（也兼容 prop(fieldId)）
 *   count(expr)              数组长度，或 boolean 1/0，否则非空为 1
 *   sum(expr)                对数字/数字数组求和
 *   concat(a, b, …)          字符串拼接
 *   if(cond, t, f)           三元判断
 *   括号分组：(a + b) * c
 *   一元运算：-x / +x / !x
 *   比较运算：== != >= <= > <
 *   四则运算：+ - * /
 *
 * 任何运算出错一律静默返回 null。
 */
export function evalFormula(formula: string, getProp: PropGetter): unknown {
  try {
    const trimmed = formula.trim();
    if (!trimmed) return null;
    const res = parseAndEvalFormula(trimmed, getProp);
    return isDateFieldValue(res) ? formatDateFieldValue(res) : res;
  } catch {
    return null;
  }
}

type FormulaToken =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "punct"; value: "(" | ")" | "," };

function tokenizeFormula(input: string): FormulaToken[] {
  const tokens: FormulaToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let out = "";
      let closed = false;
      while (i < n) {
        const c = input[i]!;
        if (c === "\\" && i + 1 < n) {
          out += input[i + 1]!;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        out += c;
        i++;
      }
      if (!closed) throw new Error("unterminated string");
      tokens.push({ type: "string", value: out });
      continue;
    }

    if (/\d/.test(ch) || (ch === "." && i + 1 < n && /\d/.test(input[i + 1]!))) {
      let start = i;
      let hasDot = false;
      while (i < n) {
        const c = input[i]!;
        if (/\d/.test(c)) {
          i++;
        } else if (c === "." && !hasDot) {
          hasDot = true;
          i++;
        } else {
          break;
        }
      }
      const num = Number(input.slice(start, i));
      if (!Number.isFinite(num)) throw new Error("invalid number");
      tokens.push({ type: "number", value: num });
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < n && /[\w-]/.test(input[i]!)) {
        // 仅允许标识符内字母数字下划线（连字符留作减号运算符，除非紧跟在 prop(field-id) 中）
        if (input[i] === "-") break;
        i++;
      }
      tokens.push({ type: "ident", value: input.slice(start, i) });
      continue;
    }

    const two = input.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === ">=" || two === "<=") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === ">" || ch === "<" || ch === "!") {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }

    if (ch === "(" || ch === ")" || ch === ",") {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }

    throw new Error(`unexpected character: ${ch}`);
  }

  return tokens;
}

function toNum(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (trimmed !== "") {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
  }
  if (Array.isArray(v)) {
    return v.reduce<number>((sum, x) => {
      const n = typeof x === "number" ? x : typeof x === "string" ? Number(x) : NaN;
      return sum + (Number.isFinite(n) ? n : 0);
    }, 0);
  }
  throw new Error("not a number");
}

function isTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === "" || v === false || v === 0) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isDateFieldValue(v)) return Boolean(extractDateStart(v));
  return true;
}

function formulaValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isDateFieldValue(a) || isDateFieldValue(b)) {
    return dateValuesEqual(a, b);
  }
  if ((typeof a === "number" || typeof b === "number") && a !== null && b !== null && a !== undefined && b !== undefined) {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
  }
  return false;
}

function parseAndEvalFormula(expr: string, g: PropGetter): unknown {
  const tokens = tokenizeFormula(expr);
  let pos = 0;

  const peek = (): FormulaToken | undefined => tokens[pos];
  const next = (): FormulaToken | undefined => tokens[pos++];

  function parseComparison(): unknown {
    let left = parseAdditive();
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op") break;
      if (
        tok.value !== "==" &&
        tok.value !== "!=" &&
        tok.value !== ">" &&
        tok.value !== "<" &&
        tok.value !== ">=" &&
        tok.value !== "<="
      ) {
        break;
      }
      next();
      const right = parseAdditive();
      if (tok.value === "==") left = formulaValuesEqual(left, right);
      else if (tok.value === "!=") left = !formulaValuesEqual(left, right);
      else {
        const lv = asComparable(left);
        const rv = asComparable(right);
        if (!Number.isFinite(lv) || !Number.isFinite(rv)) {
          left = false;
        } else if (tok.value === ">") left = lv > rv;
        else if (tok.value === "<") left = lv < rv;
        else if (tok.value === ">=") left = lv >= rv;
        else left = lv <= rv;
      }
    }
    return left;
  }

  function parseAdditive(): unknown {
    let left = parseMultiplicative();
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "+" && tok.value !== "-")) break;
      next();
      const right = parseMultiplicative();
      const lv = toNum(left);
      const rv = toNum(right);
      left = tok.value === "+" ? lv + rv : lv - rv;
    }
    return left;
  }

  function parseMultiplicative(): unknown {
    let left = parseUnary();
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "*" && tok.value !== "/")) break;
      next();
      const right = parseUnary();
      const lv = toNum(left);
      const rv = toNum(right);
      if (tok.value === "*") {
        left = lv * rv;
      } else {
        if (rv === 0) throw new Error("div by zero");
        left = lv / rv;
      }
    }
    return left;
  }

  function parseUnary(): unknown {
    const tok = peek();
    if (tok && tok.type === "op" && (tok.value === "-" || tok.value === "+" || tok.value === "!")) {
      next();
      const val = parseUnary();
      if (tok.value === "!") return !isTruthy(val);
      const num = toNum(val);
      return tok.value === "-" ? -num : num;
    }
    return parsePrimary();
  }

  function parseArgList(): unknown[] {
    const args: unknown[] = [];
    const close = peek();
    if (close && close.type === "punct" && close.value === ")") {
      next();
      return args;
    }
    while (true) {
      args.push(parseComparison());
      const sep = peek();
      if (sep && sep.type === "punct" && sep.value === ",") {
        next();
        continue;
      }
      if (sep && sep.type === "punct" && sep.value === ")") {
        next();
        return args;
      }
      throw new Error("expected ',' or ')'");
    }
  }

  function parsePrimary(): unknown {
    const tok = next();
    if (!tok) throw new Error("unexpected end of expression");

    if (tok.type === "number" || tok.type === "string") return tok.value;

    if (tok.type === "punct" && tok.value === "(") {
      const inner = parseComparison();
      const close = next();
      if (!close || close.type !== "punct" || close.value !== ")") {
        throw new Error("missing closing ')'");
      }
      return inner;
    }

    if (tok.type === "ident") {
      const lower = tok.value.toLowerCase();
      const following = peek();
      if (following && following.type === "punct" && following.value === "(") {
        next(); // consume '('
        if (lower === "prop") {
          const argTok = next();
          if (!argTok || (argTok.type !== "string" && argTok.type !== "ident")) {
            throw new Error("prop expects field name");
          }
          const close = next();
          if (!close || close.type !== "punct" || close.value !== ")") {
            throw new Error("prop missing ')'");
          }
          return g(argTok.value);
        }

        const args = parseArgList();
        switch (lower) {
          case "count": {
            if (args.length !== 1) throw new Error("count expects 1 arg");
            const v = args[0];
            if (Array.isArray(v)) return v.length;
            if (typeof v === "boolean") return v ? 1 : 0;
            return isTruthy(v) ? 1 : 0;
          }
          case "sum": {
            if (args.length === 0) return 0;
            return args.reduce<number>((acc, v) => acc + toNum(v), 0);
          }
          case "concat":
            return args
              .map((v) => {
                if (v === null || v === undefined) return "";
                if (isDateFieldValue(v)) return formatDateFieldValue(v);
                if (Array.isArray(v)) {
                  return v
                    .map((x) => (isDateFieldValue(x) ? formatDateFieldValue(x) : String(x)))
                    .join(", ");
                }
                return String(v);
              })
              .join("");
          case "if": {
            if (args.length < 2) return null;
            return isTruthy(args[0]) ? args[1] : args.length >= 3 ? args[2] : null;
          }
          default:
            throw new Error(`unknown function: ${lower}`);
        }
      }

      if (lower === "true") return true;
      if (lower === "false") return false;
      if (lower === "null") return null;
      throw new Error(`unexpected identifier: ${tok.value}`);
    }

    throw new Error(`unexpected token: ${JSON.stringify(tok)}`);
  }

  const out = parseComparison();
  if (pos !== tokens.length) {
    throw new Error(`trailing tokens at ${pos}`);
  }
  return out;
}



/**
 * 把记录里的文件字段从 id 数组补全成 { id, name, mime, size, url }。
 *
 * 只查当前工作空间的活文件，并过滤掉已删除/不属于本空间的项 ——
 * 一条记录被外部改过、引用了别人的 file id 时，读出来应该消失而不是报错。
 */
export async function hydrateFileFields(
  c: import("pg").PoolClient,
  workspaceId: string,
  fields: Field[],
  rows: RecordView[],
): Promise<RecordView[]> {
  const fileFields = fields.filter((f) => f.type === "file");
  if (fileFields.length === 0 || rows.length === 0) return rows;

  const allIds = new Set<string>();
  for (const row of rows) {
    for (const f of fileFields) {
      const v = row.props[f.id];
      if (Array.isArray(v)) for (const id of v) if (typeof id === "string") allIds.add(id);
    }
  }
  const meta = new Map<string, { id: string; name: string; mime: string; size: number; url: string }>();
  if (allIds.size > 0) {
    const fres = await c.query<{ id: string; name: string; mime: string; size: string }>(
      "select id, name, mime, size from files where workspace_id = $1 and id = any($2::text[]) and deleted_at is null",
      [workspaceId, [...allIds]],
    );
    for (const r of fres.rows) {
      meta.set(r.id, { id: r.id, name: r.name, mime: r.mime, size: Number(r.size), url: `/api/files/${r.id}` });
    }
  }

  return rows.map((row) => {
    let touched = false;
    const props: Record<string, unknown> = { ...row.props };
    for (const f of fileFields) {
      const v = props[f.id];
      if (!Array.isArray(v)) continue;
      props[f.id] = v
        .map((id) => (typeof id === "string" ? meta.get(id) : undefined))
        .filter((x) => x !== undefined);
      touched = true;
    }
    return touched ? { ...row, props } : row;
  });
}

/* --------------------------- collection.query --------------------------- */

export const FILTER_OPS = [
  "eq",
  "neq",
  "contains",
  "notContains",
  "empty",
  "notEmpty",
  "is_empty",
  "is_not_empty",
  "gt",
  "lt",
  "gte",
  "lte",
  "in",
  "not_in",
] as const;

const FilterSchema = z.object({
  field: z.string(),
  op: z.enum(FILTER_OPS),
  value: z.unknown().optional(),
});

const SortSchema = z.object({
  field: z.string(),
  dir: z.enum(["asc", "desc"]).default("asc"),
});

type Filter = z.output<typeof FilterSchema>;

/**
 * 比较用的数值。数字直接比；日期字符串（含 `YYYY-MM-DD`、`YYYY-MM-DDTHH:mm`、ISO-8601）与日期对象按时间戳比。
 * 纯数字字符串不当日期：`Number("2026")` 能解析，`Date.parse` 在部分引擎里也能，
 * 两条路都通时优先数字，避免「12」被当成年份。
 */
function asComparable(v: unknown): number {
  if (typeof v === "number") return v;
  if (isDateFieldValue(v)) {
    const start = extractDateStart(v);
    return start ? parseDateComparableMs(start) : Number.NaN;
  }
  if (typeof v !== "string" || v.trim() === "") return Number.NaN;
  const trimmed = v.trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && /^-?\d+(\.\d+)?$/.test(trimmed)) return asNum;
  if (DATE_LIKE_RE.test(trimmed)) return parseDateComparableMs(trimmed);
  const asDate = Date.parse(trimmed);
  return Number.isFinite(asDate) ? asDate : Number.NaN;
}

function isDateValueOrString(v: unknown): boolean {
  if (isDateFieldValue(v)) return true;
  return typeof v === "string" && DATE_LIKE_RE.test(v.trim());
}

function dateValuesEqual(actual: unknown, expected: unknown): boolean {
  const actualStart = extractDateStart(actual);
  const expectedStart = extractDateStart(expected);
  if (!actualStart || !expectedStart) return false;
  // 筛选值为纯 YYYY-MM-DD 时，按日期前缀 YYYY-MM-DD 匹配（兼容带时间或区间对象）
  if (DATE_ONLY_RE.test(expectedStart)) {
    return actualStart.slice(0, 10) === expectedStart;
  }
  const aMs = parseDateComparableMs(actualStart);
  const bMs = parseDateComparableMs(expectedStart);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs === bMs;
  return actualStart === expectedStart;
}

function toFilterList(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((x) => String(x));
  if (typeof val === "string") {
    return val.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (val === null || val === undefined) return [];
  return [String(val)];
}

/** 在内存里判断一条记录是否命中筛选。字段少时比拼 SQL 更快也更安全。 */
export function matchesFilter(rec: Record<string, unknown>, f: Filter): boolean {
  const v = rec[f.field];
  const dateStart = isDateFieldValue(v) ? extractDateStart(v) : null;
  const empty =
    v === undefined ||
    v === null ||
    v === "" ||
    (Array.isArray(v) && v.length === 0) ||
    (isDateFieldValue(v) && !dateStart);

  switch (f.op) {
    case "empty":
    case "is_empty":
      return empty;
    case "notEmpty":
    case "is_not_empty":
      return !empty;
    case "eq": {
      if (empty) return false;
      if (isDateValueOrString(v) && isDateValueOrString(f.value)) {
        return dateValuesEqual(v, f.value);
      }
      return String(v) === String(f.value);
    }
    case "neq": {
      if (empty) return String(f.value ?? "") !== "";
      if (isDateValueOrString(v) && isDateValueOrString(f.value)) {
        return !dateValuesEqual(v, f.value);
      }
      return String(v) !== String(f.value);
    }
    case "in":
    case "not_in": {
      if (empty) return f.op === "not_in";
      const list = toFilterList(f.value);
      const hit = Array.isArray(v)
        ? v.some((x) => list.includes(String(x)))
        : isDateFieldValue(v)
          ? list.some((item) => dateValuesEqual(v, item))
          : list.includes(String(v));
      return f.op === "in" ? hit : !hit;
    }
    case "contains":
    case "notContains": {
      if (empty) return f.op === "notContains";
      const needle = String(f.value ?? "");
      const hit = Array.isArray(v)
        ? v.some((x) => String(x).includes(needle))
        : isDateFieldValue(v)
          ? formatDateFieldValue(v).includes(needle) || (dateStart ?? "").includes(needle)
          : String(v).includes(needle);
      return f.op === "contains" ? hit : !hit;
    }
    case "gt":
    case "lt":
    case "gte":
    case "lte": {
      if (empty) return false;
      const a = asComparable(v);
      const b = asComparable(f.value);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      if (f.op === "gt") return a > b;
      if (f.op === "lt") return a < b;
      if (f.op === "gte") return a >= b;
      return a <= b;
    }
  }
}

export function compareValues(a: unknown, b: unknown): number {
  const aVal = isDateFieldValue(a) ? extractDateStart(a) : a;
  const bVal = isDateFieldValue(b) ? extractDateStart(b) : b;
  const ea = aVal === undefined || aVal === null || aVal === "";
  const eb = bVal === undefined || bVal === null || bVal === "";
  // 空值永远排最后，不论升降序 —— 否则升序时满屏空行挡在最前面
  if (ea && eb) return 0;
  if (ea) return 1;
  if (eb) return -1;
  if (typeof aVal === "number" && typeof bVal === "number") return aVal - bVal;
  if (typeof aVal === "boolean" && typeof bVal === "boolean") return Number(aVal) - Number(bVal);
  if (
    typeof aVal === "string" &&
    typeof bVal === "string" &&
    DATE_LIKE_RE.test(aVal.trim()) &&
    DATE_LIKE_RE.test(bVal.trim())
  ) {
    const aMs = parseDateComparableMs(aVal);
    const bMs = parseDateComparableMs(bVal);
    if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs - bMs;
  }
  return String(aVal).localeCompare(String(bVal), "zh-Hans-CN");
}

async function enrichRecordsWithDerived(
  c: import("pg").PoolClient,
  workspaceId: string,
  principalId: string,
  fields: Field[],
  inputRows: RecordView[],
  opts: { hydrateFiles?: boolean } = {},
): Promise<{ rows: RecordView[]; relationTitles: Record<string, string> }> {
  let rows = inputRows;
  const relationFields = fields.filter((f) => f.type === "relation");
  const rollupFields = fields.filter((f) => f.type === "rollup" && f.rollupRelation);
  const relationTitles: Record<string, string> = {};

  if (relationFields.length > 0 || rollupFields.length > 0) {
    const targetIds = new Set<string>();
    for (const row of rows) {
      for (const rf of relationFields) {
        for (const id of extractRelationIds(row.props[rf.id])) targetIds.add(id);
      }
    }
    const targetMap = new Map<string, { title: string; props: Record<string, unknown> }>();
    if (targetIds.size > 0) {
      const relRes = await c.query<{ id: string; title: string; props: Record<string, unknown> }>(
        `select n.id, n.title, n.props from nodes n
          where n.workspace_id = $1 and n.id = any($2::text[]) and n.type = 'record' and n.deleted_at is null
            and ${nodeViewerAclExistsSql("$3", "n")}`,
        [workspaceId, [...targetIds], subjectOf(principalId)],
      );
      for (const r of relRes.rows) {
        targetMap.set(r.id, { title: r.title, props: r.props });
        relationTitles[r.id] = r.title;
      }
    }
    if (rollupFields.length > 0) {
      rows = rows.map((row) => {
        const extra: Record<string, unknown> = {};
        for (const f of rollupFields) {
          const linkedIds = extractRelationIds(row.props[f.rollupRelation!]);
          const linked = linkedIds
            .map((id) => targetMap.get(id))
            .filter((x): x is { title: string; props: Record<string, unknown> } => Boolean(x));
          extra[f.id] = computeRollupValue(f.rollupFn ?? "count", linked, f.rollupTargetField);
        }
        return { ...row, props: { ...row.props, ...extra } };
      });
    }
  }

  // 计算 formula 字段（只读，不落库；在 rollup 之后求值以允许公式引用汇总列）
  const formulaFields = fields.filter((f) => f.type === "formula" && f.formula);
  if (formulaFields.length > 0) {
    rows = rows.map((row) => {
      const extra: Record<string, unknown> = {};
      for (const f of formulaFields) {
        extra[f.id] = evalFormula(f.formula!, (fieldId) => row.props[fieldId]);
      }
      return { ...row, props: { ...row.props, ...extra } };
    });
  }

  // 文件字段存的是 id 数组，输出前补全成元数据（按需推迟到分页切片之后执行）
  if (opts.hydrateFiles !== false) {
    rows = await hydrateFileFields(c, workspaceId, fields, rows);
  }
  return { rows, relationTitles };
}

type RecordListRow = Pick<
  NodeRow,
  "id" | "parent_id" | "title" | "props" | "sort_key" | "created_by" | "updated_by" | "updated_at"
>;

const RECORD_SELECT_COLS =
  "id, parent_id, title, props, sort_key, created_by, updated_by, updated_at";

function parseOffsetCursor(cursor?: string): number {
  if (!cursor) return 0;
  if (cursor.startsWith("offset:")) {
    const n = Number.parseInt(cursor.slice("offset:".length), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  return 0;
}

export const collectionQuery = defineOp({
  name: "collection.query",
  title: "查询集合记录",
  description:
    "读取集合（collection）的字段定义与一页记录。可按字段筛选、排序，也可指定 recordId 精确获取单条已派生记录。" +
    "用于表格视图，也是 Agent 读取结构化数据的入口。分页按游标（nextCursor），不要把 limit 调大当全量用。" +
    "只读操作。",
  input: z.object({
    collectionId: z.string(),
    recordId: z.string().optional().describe("可选：仅查询指定单条记录并附带字段 schema 与派生列"),
    filters: z.array(FilterSchema).max(20).optional(),
    sorts: z.array(SortSchema).max(10).optional(),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional().describe("上一页返回的 nextCursor"),
  }),
  output: z.object({
    fields: z.array(z.custom<Field>()),
    rows: z.array(z.custom<RecordView>()),
    nextCursor: z.string().nullable(),
    total: z.number(),
    templates: z.array(RecordTemplateSchema).optional(),
    relationTitles: z.record(z.string(), z.string()).optional(),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const { fields, templates } = await loadCollection(c, input.collectionId);

    // 单记录精确查询（O(1)，不受 200 行分页上限限制，供记录全页视图使用）
    if (input.recordId) {
      const singleRes = await c.query<RecordListRow>(
        `select ${RECORD_SELECT_COLS} from nodes
          where id = $1 and parent_id = $2 and type = 'record' and deleted_at is null
          limit 1`,
        [input.recordId, input.collectionId],
      );
      const enriched = await enrichRecordsWithDerived(
        c,
        ctx.principal.workspace_id,
        ctx.principal.id,
        fields,
        singleRes.rows.map((r) => toRecordView(r as NodeRow)),
      );
      return {
        fields,
        rows: enriched.rows,
        nextCursor: null,
        total: enriched.rows.length,
        templates,
        relationTitles: enriched.relationTitles,
      };
    }

    const hasFilters = Boolean(input.filters?.length);
    const hasSorts = Boolean(input.sorts?.length);

    // 无筛选无排序：走原生 sort_key keyset 分页，只查当前页（且不拉取 doc 大字段）
    if (!hasFilters && !hasSorts) {
      const res = await c.query<RecordListRow>(
        `select ${RECORD_SELECT_COLS} from nodes
          where parent_id = $1 and type = 'record' and deleted_at is null
            and ($2::text is null or sort_key collate "C" > $2)
          order by sort_key collate "C"
          limit $3`,
        [input.collectionId, input.cursor ?? null, input.limit + 1],
      );

      const hasMore = res.rows.length > input.limit;
      const page = hasMore ? res.rows.slice(0, input.limit) : res.rows;
      const enriched = await enrichRecordsWithDerived(
        c,
        ctx.principal.workspace_id,
        ctx.principal.id,
        fields,
        page.map((r) => toRecordView(r as NodeRow)),
      );

      const countRes = await c.query<{ n: string }>(
        "select count(*)::text as n from nodes where parent_id = $1 and type = 'record' and deleted_at is null",
        [input.collectionId],
      );

      return {
        fields,
        rows: enriched.rows,
        nextCursor: hasMore ? (page[page.length - 1]?.sort_key ?? null) : null,
        total: Number(countRes.rows[0]?.n ?? 0),
        templates,
        relationTitles: enriched.relationTitles,
      };
    }

    // 有筛选或排序：必须先在全量记录上完成派生列计算、筛选与全局排序，再分页切片，
    // 否则会出现「每页各自局部排序」「筛选漏掉后续页记录」「total 仍是未筛选总数」等数据错误。
    const allRes = await c.query<RecordListRow>(
      `select ${RECORD_SELECT_COLS} from nodes
        where parent_id = $1 and type = 'record' and deleted_at is null
        order by sort_key collate "C"`,
      [input.collectionId],
    );

    const sortKeyById = new Map<string, string>();
    for (const r of allRes.rows) sortKeyById.set(r.id, r.sort_key);

    const enrichedAll = await enrichRecordsWithDerived(
      c,
      ctx.principal.workspace_id,
      ctx.principal.id,
      fields,
      allRes.rows.map((r) => toRecordView(r as NodeRow)),
      { hydrateFiles: false },
    );

    let matched = enrichedAll.rows;
    for (const f of input.filters ?? []) {
      matched = matched.filter((r) => matchesFilter(r.props, f));
    }

    const total = matched.length;

    if (hasSorts) {
      matched = [...matched].sort((a, b) => {
        for (const s of input.sorts ?? []) {
          const r = compareValues(a.props[s.field], b.props[s.field]);
          if (r !== 0) return s.dir === "asc" ? r : -r;
        }
        const ka = sortKeyById.get(a.id) ?? a.id;
        const kb = sortKeyById.get(b.id) ?? b.id;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    }

    const offset = parseOffsetCursor(input.cursor);
    const sliced = matched.slice(offset, offset + input.limit);
    const hydratedRows = await hydrateFileFields(c, ctx.principal.workspace_id, fields, sliced);
    const nextOffset = offset + sliced.length;

    return {
      fields,
      rows: hydratedRows,
      nextCursor: nextOffset < total ? `offset:${nextOffset}` : null,
      total,
      templates,
      relationTitles: enrichedAll.relationTitles,
    };
  },
});

/* ---------------------------- record.create ---------------------------- */

async function nextSortKey(c: import("pg").PoolClient, collectionId: string): Promise<string> {
  const res = await c.query<{ sort_key: string }>(
    "select sort_key from nodes where parent_id = $1 order by sort_key collate \"C\" desc limit 1",
    [collectionId],
  );
  return keyBetween(res.rows[0]?.sort_key ?? null, null);
}

/**
 * 记录标题的兜底：字段里第一个非空的文本值。
 * 表格首列永远有东西，用户不必额外维护一个 title 字段。
 */
function deriveTitle(fields: Field[], props: Record<string, unknown>, fallback: string): string {
  for (const f of fields) {
    if (f.type !== "text" && f.type !== "url") continue;
    const v = props[f.id];
    if (typeof v === "string" && v.trim() !== "") return v.slice(0, 200);
  }
  return fallback;
}

export const recordCreate = defineOp({
  name: "record.create",
  title: "新增集合记录",
  description:
    "在集合下新增一行记录。values 的键是字段 id，值按字段类型校验；" +
    "未知字段会报错而不是被静默丢弃。标题自动取第一个非空文本字段。" +
    "低风险可逆操作，会记录审计。",
  input: z.object({
    collectionId: z.string(),
    values: z.record(z.string(), z.unknown()).default({}),
    templateId: z.string().optional().describe("可选：套用的记录模板 ID，自动填充预设字段与正文"),
    bodyMarkdown: z.string().max(50_000).optional().describe("可选：记录详情页初始 Markdown 正文"),
  }),
  output: z.object({
    record: z.custom<RecordView>(),
    node: z.custom<NodeView>(),
    relationTitles: z.record(z.string(), z.string()).optional(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const { row: collection, fields, templates } = await loadCollection(c, input.collectionId);
    let mergedValues: Record<string, unknown> = { ...input.values };
    let bodyMd = input.bodyMarkdown ?? "";
    if (input.templateId) {
      const tpl = templates.find((t) => t.id === input.templateId);
      if (!tpl) throw new AppError("not_found", "记录模板不存在");
      const validIds = new Set(fields.filter((f) => f.type !== "formula" && f.type !== "rollup").map((f) => f.id));
      const baseFromTpl: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(tpl.values)) {
        if (validIds.has(k)) baseFromTpl[k] = v;
      }
      mergedValues = { ...baseFromTpl, ...input.values };
      if (input.bodyMarkdown === undefined && tpl.bodyMarkdown) {
        bodyMd = tpl.bodyMarkdown;
      }
    }
    const props = normalizeRecordProps(fields, mergedValues);
    const title = deriveTitle(fields, props, "未命名记录");
    const sortKey = await nextSortKey(c, input.collectionId);
    const parsedTree = bodyMd.trim()
      ? normalizeTree(markdownToInput(bodyMd), ctx.principal.id)
      : null;
    const docJson = parsedTree ? JSON.stringify(parsedTree) : null;
    const plainText = parsedTree ? treeText(parsedTree) : null;
    const withPlainText = await hasNodesPlainTextColumn(c, ctx.pool);

    const res = withPlainText
      ? await c.query<NodeRow>(
          `insert into nodes
            (id, workspace_id, space_id, parent_id, type, title, props, doc, plain_text, sort_key, created_by, updated_by)
           values ($1,$2,$3,$4,'record',$5,$6::jsonb,$7::jsonb,$8,$9,$10,$10)
           returning *`,
          [
            ulid(),
            ctx.principal.workspace_id,
            collection.space_id,
            input.collectionId,
            title,
            JSON.stringify(props),
            docJson,
            plainText,
            sortKey,
            ctx.principal.id,
          ],
        )
      : await c.query<NodeRow>(
          `insert into nodes
            (id, workspace_id, space_id, parent_id, type, title, props, doc, sort_key, created_by, updated_by)
           values ($1,$2,$3,$4,'record',$5,$6::jsonb,$7::jsonb,$8,$9,$9)
           returning *`,
          [
            ulid(),
            ctx.principal.workspace_id,
            collection.space_id,
            input.collectionId,
            title,
            JSON.stringify(props),
            docJson,
            sortKey,
            ctx.principal.id,
          ],
        );
    const created = res.rows[0]!;
    await syncRecordRelationEdges(c, ctx.principal.workspace_id, created.id, fields, props, ctx.principal.id);
    if (parsedTree) {
      await syncNodeLinks(c, ctx.principal.workspace_id, created.id, parsedTree, ctx.principal.id);
    }

    await recordChange(c, ctx, {
      op: "record.create",
      riskClass: 1,
      nodeId: created.id,
      payload: {
        recordId: created.id,
        collectionId: input.collectionId,
        values: props,
        templateId: input.templateId ?? null,
      },
      inverse: { kind: "record.delete", recordId: created.id },
    });

    const enriched = await enrichRecordsWithDerived(
      c,
      ctx.principal.workspace_id,
      ctx.principal.id,
      fields,
      [toRecordView(created)],
    );
    return { record: enriched.rows[0]!, node: toNodeView(created), relationTitles: enriched.relationTitles };
  },
});

/* ---------------------------- record.update ---------------------------- */

export const recordUpdate = defineOp({
  name: "record.update",
  title: "修改集合记录",
  description:
    "按字段 id 修改一行记录的部分字段。值为空字符串或 null 表示清空这一格。" +
    "只改动传入的字段，其余字段保持不变。低风险可逆操作，会记录审计。",
  input: z.object({
    recordId: z.string(),
    values: z.record(z.string(), z.unknown()),
  }),
  output: z.object({
    record: z.custom<RecordView>(),
    relationTitles: z.record(z.string(), z.string()).optional(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.recordId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<NodeRow>("select * from nodes where id = $1 and deleted_at is null", [input.recordId]);
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "记录不存在");
    if (row.type !== "record" || !row.parent_id) throw new AppError("bad_request", "目标不是集合下的记录");

    const { fields } = await loadCollection(c, row.parent_id);

    // 合并而不是覆盖：只传改动的字段，其余保留
    const before = { ...row.props };
    const merged = { ...before };
    const patch = normalizeRecordProps(fields, input.values);
    for (const [key, value] of Object.entries(input.values)) {
      if (patch[key] === undefined) delete merged[key];
    }
    Object.assign(merged, patch);

    const title = deriveTitle(fields, merged, row.title);
    const updated = await c.query<NodeRow>(
      `update nodes set props = $2::jsonb, title = $3, updated_by = $4, updated_at = now()
        where id = $1 returning *`,
      [input.recordId, JSON.stringify(merged), title, ctx.principal.id],
    );
    await syncRecordRelationEdges(c, ctx.principal.workspace_id, input.recordId, fields, merged, ctx.principal.id);

    await recordChange(c, ctx, {
      op: "record.update",
      riskClass: 1,
      nodeId: input.recordId,
      payload: { recordId: input.recordId, before, after: merged },
      inverse: { kind: "record.update", recordId: input.recordId, values: before },
    });

    const enriched = await enrichRecordsWithDerived(
      c,
      ctx.principal.workspace_id,
      ctx.principal.id,
      fields,
      [toRecordView(updated.rows[0]!)],
    );
    return { record: enriched.rows[0]!, relationTitles: enriched.relationTitles };
  },
});
/* --------------------------- collection.updateSchema --------------------------- */

/** 字段 id 只给机器用：用户改的是显示名 */
const FIELD_ID = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * 改类型时能保住的值就保住，保不住的返回 undefined（清空）。
 */
function convertValue(from: Field, to: Field, raw: unknown): unknown {
  if (raw === null || raw === undefined) return undefined;
  try {
    if (from.type === to.type) {
      if (to.type === "select" || to.type === "status") {
        const labels = getOptionLabels(to.options ?? (to.type === "status" ? DEFAULT_STATUS_OPTIONS : undefined));
        return typeof raw === "string" && labels.includes(raw) ? raw : undefined;
      }
      if (to.type === "multiSelect" && Array.isArray(raw)) {
        const labels = getOptionLabels(to.options);
        const kept = raw.filter((v): v is string => typeof v === "string" && labels.includes(v));
        return kept.length > 0 ? kept : undefined;
      }
      return raw;
    }
    const asText = Array.isArray(raw)
      ? raw.join(", ")
      : isDateFieldValue(raw)
        ? formatDateFieldValue(raw)
        : String(raw);
    switch (to.type) {
      case "text":
      case "person":
        return asText.slice(0, 5000) || undefined;
      case "url":
      case "number":
        return normalizeFieldValue(to, asText);
      case "date":
        return normalizeFieldValue(to, isDateFieldValue(raw) ? raw : asText);
      case "checkbox":
        if (from.type === "number") return raw !== 0;
        return ["true", "1", "yes", "是"].includes(asText.trim().toLowerCase()) || undefined;
      case "select":
      case "status": {
        const labels = getOptionLabels(to.options ?? (to.type === "status" ? DEFAULT_STATUS_OPTIONS : undefined));
        return labels.find((o) => o === asText);
      }
      case "multiSelect": {
        const labels = getOptionLabels(to.options);
        const parts = asText.split(",").map((x) => x.trim()).filter(Boolean);
        const kept = parts.filter((p) => labels.includes(p));
        return kept.length > 0 ? kept : undefined;
      }
      // formula / rollup 字段值由服务端即时计算，不存入记录，转换时清空
      case "formula":
      case "rollup":
        return undefined;
      // relation 字段存的是记录 id 或数组，类型变化时保留
      case "relation":
        return normalizeFieldValue(to, raw);
      // file 字段存的是 file id 数组，只在类型相同（上面 early return）时保留
      case "file":
        return undefined;
    }
  } catch {
    return undefined;
  }
}

export function convertFieldValue(from: Field, to: Field, raw: unknown): unknown {
  return convertValue(from, to, raw);
}

export function sameFieldValueShape(a: Field, b: Field): boolean {
  return sameShape(a, b);
}

/** 比较 select / multiSelect / status 字段的选项元数据（color / group）是否有变化 */
export function hasOptionStyleDiff(a: Field, b: Field): boolean {
  if (a.type !== b.type) return false;
  if (a.type !== "select" && a.type !== "multiSelect" && a.type !== "status") return false;
  const aNorm = (a.options ?? (a.type === "status" ? DEFAULT_STATUS_OPTIONS : [])).map(normalizeOptionItem);
  const bNorm = (b.options ?? (b.type === "status" ? DEFAULT_STATUS_OPTIONS : [])).map(normalizeOptionItem);
  return JSON.stringify(aNorm) !== JSON.stringify(bNorm);
}

function sameShape(a: Field, b: Field): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "select" || a.type === "multiSelect" || a.type === "status") {
    const aLabels = getOptionLabels(a.options ?? (a.type === "status" ? DEFAULT_STATUS_OPTIONS : undefined));
    const bLabels = getOptionLabels(b.options ?? (b.type === "status" ? DEFAULT_STATUS_OPTIONS : undefined));
    return JSON.stringify(aLabels) === JSON.stringify(bLabels);
  }
  return JSON.stringify(getOptionLabels(a.options)) === JSON.stringify(getOptionLabels(b.options));
}

export const collectionUpdateSchema = defineOp({
  name: "collection.updateSchema",
  title: "修改集合字段定义",
  description:
    "整体替换一个集合的字段定义（增删改字段、改名、改类型、显示或隐藏）。" +
    "删除字段会同时清掉所有记录里这个字段的值；改类型或改选项时，能自动转换的值留下，不能转换的清空。" +
    "低风险可逆操作，会记录审计。",
  input: z.object({
    collectionId: z.string(),
    fields: z.array(FieldSchema).min(1).max(100),
  }),
  output: z.object({ fields: z.array(FieldSchema) }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    // 这里只校验节点与会话，不要求已有 schema：新建集合时 schema 可能
    // 完全不存在（历史数据或节点创建后字段定义未落库），本操作正是用来
    // 建立字段定义的入口，缺 schema 时按空字段集处理。
    const row = await loadCollectionRow(c, input.collectionId);
    const before = SchemaSchema.safeParse(row.props["schema"]).data?.fields ?? [];

    // status 字段若未提供 options，自动补全三阶段默认选项（未开始 / 进行中 / 已完成）
    const normalizedFields: Field[] = input.fields.map((f) => {
      if (f.type === "status" && (!f.options || f.options.length === 0)) {
        return {
          ...f,
          options: DEFAULT_STATUS_OPTIONS.map((o) => (typeof o === "string" ? o : { ...o })),
        };
      }
      return f;
    });

    const ids = new Set<string>();
    const names = new Set<string>();
    for (const f of normalizedFields) {
      if (!FIELD_ID.test(f.id)) {
        throw new AppError("bad_request", `字段 id「${f.id}」不合法：小写字母开头，只含小写字母、数字和下划线`);
      }
      if (ids.has(f.id)) throw new AppError("bad_request", `字段 id「${f.id}」重复`);
      ids.add(f.id);
      if (names.has(f.name)) throw new AppError("bad_request", `字段名「${f.name}」重复`);
      names.add(f.name);
      if ((f.type === "select" || f.type === "multiSelect") && !(f.options && f.options.length > 0)) {
        throw new AppError("bad_request", `字段「${f.name}」是选项类型，至少要有一个选项`);
      }
      if (f.type === "formula" && !f.formula) {
        throw new AppError("bad_request", `字段「${f.name}」是计算字段，必须提供 formula`);
      }
      if (f.type === "relation" && !f.relationTarget) {
        throw new AppError("bad_request", `字段「${f.name}」是关联字段，必须提供 relationTarget`);
      }
      if (f.type === "rollup") {
        if (!f.rollupRelation) {
          throw new AppError("bad_request", `字段「${f.name}」是汇总字段，必须指定 rollupRelation`);
        }
        const relField = normalizedFields.find((x) => x.id === f.rollupRelation && x.type === "relation");
        if (!relField) {
          throw new AppError("bad_request", `汇总字段「${f.name}」引用的关联字段「${f.rollupRelation}」不存在或不是 relation 类型`);
        }
      }
    }

    const oldById = new Map(before.map((f) => [f.id, f]));
    const changed = normalizedFields.filter((f) => {
      const old = oldById.get(f.id);
      return old !== undefined && !sameShape(old, f);
    });
    const removed = before.filter((f) => !ids.has(f.id)).map((f) => f.id);

    if (changed.length > 0 || removed.length > 0) {
      const res = await c.query<{ id: string; props: Record<string, unknown> }>(
        "select id, props from nodes where parent_id = $1 and type = 'record' and deleted_at is null",
        [input.collectionId],
      );
      for (const rec of res.rows) {
        const next = { ...rec.props };
        let dirty = false;
        for (const id of removed) {
          if (id in next) { delete next[id]; dirty = true; }
        }
        for (const f of changed) {
          if (!(f.id in next)) continue;
          const kept = convertValue(oldById.get(f.id)!, f, next[f.id]);
          if (kept === next[f.id]) continue;
          if (kept === undefined) delete next[f.id];
          else next[f.id] = kept;
          dirty = true;
        }
        if (dirty) await c.query("update nodes set props = $2::jsonb where id = $1", [rec.id, JSON.stringify(next)]);
      }
    }

    const props = { ...row.props, schema: { fields: normalizedFields } };
    await c.query(
      "update nodes set props = $2::jsonb, updated_by = $3, updated_at = now() where id = $1",
      [input.collectionId, JSON.stringify(props), ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "collection.updateSchema",
      riskClass: 1,
      nodeId: input.collectionId,
      payload: { collectionId: input.collectionId, before, after: normalizedFields },
      inverse: { kind: "collection.updateSchema", collectionId: input.collectionId, fields: before },
    });

    return { fields: normalizedFields };
  },
});

/* ---------------------------- 记录模板（Record Templates） ---------------------------- */

export const collectionSaveTemplate = defineOp({
  name: "collection.saveTemplate",
  title: "保存集合记录模板",
  description:
    "在集合中新建或更新一个记录模板（预设字段值 + 初始 Markdown 正文）。" +
    "之后调用 record.create 传入 templateId 即可按模板一键创建记录。",
  input: z.object({
    collectionId: z.string(),
    id: z.string().min(1).max(64).optional().describe("编辑已有模板时传模板 id；省略则新建"),
    name: z.string().trim().min(1).max(120),
    values: z.record(z.string(), z.unknown()).default({}),
    bodyMarkdown: z.string().max(50_000).default(""),
  }),
  output: z.object({
    template: RecordTemplateSchema,
    templates: z.array(RecordTemplateSchema),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const { row, fields, templates: before } = await loadCollection(c, input.collectionId);
    const normalizedValues = normalizeRecordProps(fields, input.values);
    const id = input.id ?? ulid();
    const tpl: RecordTemplate = {
      id,
      name: input.name,
      values: normalizedValues,
      bodyMarkdown: input.bodyMarkdown,
    };
    const idx = before.findIndex((t) => t.id === id);
    const next = idx >= 0 ? before.map((t, i) => (i === idx ? tpl : t)) : [...before, tpl];

    const nextProps = { ...row.props, templates: next };
    await c.query(
      "update nodes set props = $2::jsonb, updated_by = $3, updated_at = now() where id = $1",
      [input.collectionId, JSON.stringify(nextProps), ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "collection.saveTemplate",
      riskClass: 1,
      nodeId: input.collectionId,
      payload: { collectionId: input.collectionId, template: tpl },
      inverse: { kind: "collection.restoreTemplates", collectionId: input.collectionId, templates: before },
    });

    return { template: tpl, templates: next };
  },
});

export const collectionDeleteTemplate = defineOp({
  name: "collection.deleteTemplate",
  title: "删除集合记录模板",
  description: "从集合中移除指定的记录模板（不影响已创建的记录）。",
  input: z.object({
    collectionId: z.string(),
    templateId: z.string().min(1).max(64),
  }),
  output: z.object({ templates: z.array(RecordTemplateSchema) }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const { row, templates: before } = await loadCollection(c, input.collectionId);
    const next = before.filter((t) => t.id !== input.templateId);
    if (next.length === before.length) {
      throw new AppError("not_found", "记录模板不存在");
    }

    const nextProps = { ...row.props, templates: next };
    await c.query(
      "update nodes set props = $2::jsonb, updated_by = $3, updated_at = now() where id = $1",
      [input.collectionId, JSON.stringify(nextProps), ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "collection.deleteTemplate",
      riskClass: 1,
      nodeId: input.collectionId,
      payload: { collectionId: input.collectionId, templateId: input.templateId },
      inverse: { kind: "collection.restoreTemplates", collectionId: input.collectionId, templates: before },
    });

    return { templates: next };
  },
});
