/**
 * 集合（collection）与记录（record）。
 *
 * 结构约定见 docs/developer/architecture.md §3：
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
import { defineOp, type OpContext } from "../types.js";
import { recordChange } from "../audit.js";
import { syncNodeLinks, syncRecordRelationEdges } from "../links.js";
import { accessSubjects, assertNodeTags, resolveTagProps, TagsSchema, assertExpectedRevision, nodeTagsAllowedSql, RevisionSchema, assertDelegatedAccess, allSubjectsViewNodeSql, subjectParams } from "../policy.js";
import { buildNodePlainText, hasNodesPlainTextColumn } from "../plain-text.js";
import { assertUniqueJournalDate, journalDateFieldIds, journalPageProps, lockJournalCollections, lockRecordAndCollection, resolveRecordPrimaryTextField } from "../journal-records.js";
import { RETURNING_NODE, toNodeView, type NodeView } from "./nodes.js";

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
  "createdTime",
  "createdBy",
  "lastEditedTime",
  "lastEditedBy",
  "uniqueId",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const SYSTEM_FIELD_TYPES = [
  "createdTime",
  "createdBy",
  "lastEditedTime",
  "lastEditedBy",
  "uniqueId",
] as const;
export type SystemFieldType = (typeof SYSTEM_FIELD_TYPES)[number];

export function isSystemFieldType(type: string): type is SystemFieldType {
  return (SYSTEM_FIELD_TYPES as readonly string[]).includes(type);
}

export function isReadOnlyFieldType(type: string): boolean {
  return type === "formula" || type === "rollup" || isSystemFieldType(type);
}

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

export function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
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
    return isValidCalendarDate(y, m, d) ? Date.parse(`${s}T00:00:00Z`) : Number.NaN;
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
    return Date.parse(`${s.replace(" ", "T")}Z`);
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

export const RelationOptionsSchema = z.object({
  bidirectional: z.boolean().optional(),
  targetCollectionId: z.string().optional(),
  syncedPropertyId: z.string().max(64).optional(),
  inverseFieldName: z.string().max(120).optional(),
});
export type RelationOptions = z.output<typeof RelationOptionsSchema>;

export const FieldSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  type: z.enum(FIELD_TYPES),
  options: z.array(OptionItemSchema).optional().describe("select / multiSelect / status 的可选值"),
  /** 计算公式（formula 字段专用）：prop("fieldId") 或 prop("字段名") 引用字段 */
  formula: z.string().max(2000).optional(),
  /** 关联目标集合 id（relation 字段专用） */
  relationTarget: z.string().optional(),
  /** 是否开启双向关联（relation 字段专用） */
  bidirectional: z.boolean().optional(),
  /** 双向关联同步到目标集合的反向 relation 字段 id */
  syncedPropertyId: z.string().max(64).optional(),
  /** 双向关联目标集合反向字段的名称（可选，默认源集合标题） */
  inverseFieldName: z.string().max(120).optional(),
  /** 唯一编号前缀（uniqueId 字段专用，如 "TASK-"） */
  uniqueIdPrefix: z.string().max(24).optional(),
  /** 汇总依赖的本集合 relation 字段 id（rollup 字段专用） */
  rollupRelation: z.string().optional(),
  /** 汇总读取的目标集合字段 id（rollup 字段专用，count 时可省略或填 title） */
  rollupTargetField: z.string().optional(),
  /** 汇总聚合函数（rollup 字段专用） */
  rollupFn: z.enum(ROLLUP_FNS).optional(),
  /** 隐藏的字段不出现在任何视图里，数据仍保留在记录中 */
  hidden: z.boolean().optional(),
  primary: z.boolean().optional(),
  /** 敏感字段（如薪资、密钥、合同金额）：Agent 修改该列值或字段结构时自动抬升风险等级 */
  sensitive: z.boolean().optional().describe("敏感字段：Agent 修改该列值或结构时自动抬升风险等级"),
});

export const FieldInputSchema = FieldSchema.extend({
  options: z.union([z.array(OptionItemSchema), RelationOptionsSchema]).optional(),
});
export type FieldInput = z.output<typeof FieldInputSchema>;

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
  createdAt?: string;
  updatedAt: string;
  _formulaErrors?: Record<string, string>;
  tags?: string[];
}

function toRecordView(r: Pick<NodeRow, "id" | "parent_id" | "title" | "props" | "tags" | "created_by" | "updated_by" | "created_at" | "updated_at">): RecordView {
  return {
    id: r.id,
    collectionId: r.parent_id ?? "",
    title: r.title,
    props: r.props,
    tags: r.tags ?? [],
    createdBy: r.created_by,
    updatedBy: r.updated_by,
    createdAt: r.created_at ? r.created_at.toISOString() : r.updated_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

async function loadCollectionRow(c: import("pg").PoolClient, collectionId: string, lock = false): Promise<NodeRow> {
  const res = await c.query<NodeRow>(`select * from nodes where id = $1 and deleted_at is null ${lock ? "for share" : ""}`, [collectionId]);
  const row = res.rows[0];
  if (!row) throw new AppError("not_found", "集合不存在");
  if (row.type !== "collection") throw new AppError("bad_request", "目标节点不是集合");
  return row;
}

export async function loadRecordPrimaryTextField(c: import("pg").PoolClient, collectionId: string) {
  const { rows: [collection] } = await c.query<Pick<NodeRow, "props">>(
    "select props from nodes where id = $1 and type = 'collection' and deleted_at is null", [collectionId],
  );
  const fields = CollectionSchemaSchema.safeParse(collection?.props.schema).data?.fields ?? [];
  return resolveRecordPrimaryTextField(fields);
}

async function loadCollection(
  c: import("pg").PoolClient,
  collectionId: string,
  lock = false,
): Promise<{ row: NodeRow; fields: Field[]; templates: RecordTemplate[]; savedViews?: SavedViewSpec[] }> {
  const row = await loadCollectionRow(c, collectionId, lock);
  const parsed = SchemaSchema.safeParse(row.props["schema"]);
  if (!parsed.success) {
    throw new AppError("bad_request", "集合缺少合法的字段定义（props.schema）", parsed.error.issues);
  }
  const tplParsed = z.array(RecordTemplateSchema).safeParse(row.props["templates"]);
  const templates = tplParsed.success ? tplParsed.data : [];
  const viewsParsed = z.array(SavedViewSpecSchema).safeParse(row.props["savedViews"]);
  const savedViews = viewsParsed.success && viewsParsed.data.length > 0 ? viewsParsed.data : undefined;
  return { row, fields: parsed.data.fields, templates, savedViews };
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
    case "createdTime":
    case "createdBy":
    case "lastEditedTime":
    case "lastEditedBy":
    case "uniqueId":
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
    if (isReadOnlyFieldType(field.type)) {
      throw new AppError("bad_request", `字段「${field.name}」是只读派生字段，不能直接写入`);
    }
    const value = normalizeFieldValue(field, raw);
    if (value !== undefined) out[key] = value;
  }
  return out;
}


/* ───────────────────── formula 计算引擎（单记录） ───────────────────── */

type PropGetter = (fieldId: string) => unknown;

export interface FormulaEvalResult {
  value: unknown;
  error?: string;
}

/**
 * 把 formula 字符串对一条记录求值，返回 `{ value, error? }`（用于记录行错误诊断）。
 *
 * 支持的语法（函数名大小写不限）：
 *   prop("fieldId" | "字段名") 读取字段值（支持字段 id 或显示名）
 *   逻辑与条件：&& || ! and() or() not() if(cond, t, f)
 *   比较运算：== != >= <= > <
 *   算术与拼接：+ - * / %（+ 任一侧为字符串时执行字符串拼接）
 *   日期函数：now() today() dateBetween(a, b, unit) dateAdd(d, n, unit) formatDate(d, fmt)
 *   文本函数：concat(...) length(v) lower(v) upper(v) contains(a, b) replace(s, a, b) replaceAll(s, a, b)
 *   数值函数：sum(...) count(v) round(n, d?) floor(n) ceil(n) abs(n) min(...) max(...)
 */
export function evalFormulaWithDiagnostics(
  formula: string,
  getProp: PropGetter,
  now: Date = new Date(),
): FormulaEvalResult {
  try {
    const trimmed = formula.trim();
    if (!trimmed) return { value: null };
    const ast = parseFormulaAst(trimmed);
    const res = evaluateAst(ast, getProp, now);
    const formatted = isDateFieldValue(res) ? formatDateFieldValue(res) : res;
    return { value: formatted };
  } catch (err) {
    return {
      value: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 把 formula 字符串对一条记录求值。任何运算出错静默返回 null（向后兼容）。
 */
export function evalFormula(formula: string, getProp: PropGetter, now: Date = new Date()): unknown {
  return evalFormulaWithDiagnostics(formula, getProp, now).value;
}

type FormulaToken =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "punct"; value: "(" | ")" | "," };

type FormulaAst =
  | { kind: "literal"; value: number | string | boolean | null }
  | { kind: "prop"; name: string }
  | { kind: "unary"; op: "-" | "+" | "!"; arg: FormulaAst }
  | { kind: "binary"; op: string; left: FormulaAst; right: FormulaAst }
  | { kind: "call"; name: string; args: FormulaAst[] };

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
      const start = i;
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
        if (input[i] === "-") break;
        i++;
      }
      tokens.push({ type: "ident", value: input.slice(start, i) });
      continue;
    }

    const two = input.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === ">=" || two === "<=" || two === "&&" || two === "||") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }

    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === ">" ||
      ch === "<" ||
      ch === "!"
    ) {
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

function parseFormulaAst(expr: string): FormulaAst {
  const tokens = tokenizeFormula(expr);
  let pos = 0;

  const peek = (): FormulaToken | undefined => tokens[pos];
  const next = (): FormulaToken | undefined => tokens[pos++];

  function parseOr(): FormulaAst {
    let left = parseAnd();
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || tok.value !== "||") break;
      next();
      const right = parseAnd();
      left = { kind: "binary", op: "||", left, right };
    }
    return left;
  }

  function parseAnd(): FormulaAst {
    let left = parseComparison();
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || tok.value !== "&&") break;
      next();
      const right = parseComparison();
      left = { kind: "binary", op: "&&", left, right };
    }
    return left;
  }

  function parseComparison(): FormulaAst {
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
      left = { kind: "binary", op: tok.value, left, right };
    }
    return left;
  }

  function parseAdditive(): FormulaAst {
    let left = parseMultiplicative();
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "+" && tok.value !== "-")) break;
      next();
      const right = parseMultiplicative();
      left = { kind: "binary", op: tok.value, left, right };
    }
    return left;
  }

  function parseMultiplicative(): FormulaAst {
    let left = parseUnary();
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "*" && tok.value !== "/" && tok.value !== "%")) break;
      next();
      const right = parseUnary();
      left = { kind: "binary", op: tok.value, left, right };
    }
    return left;
  }

  function parseUnary(): FormulaAst {
    const tok = peek();
    if (tok && tok.type === "op" && (tok.value === "-" || tok.value === "+" || tok.value === "!")) {
      next();
      return { kind: "unary", op: tok.value, arg: parseUnary() };
    }
    return parsePrimary();
  }

  function parseArgList(): FormulaAst[] {
    const args: FormulaAst[] = [];
    const close = peek();
    if (close && close.type === "punct" && close.value === ")") {
      next();
      return args;
    }
    while (true) {
      args.push(parseOr());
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

  function parsePrimary(): FormulaAst {
    const tok = next();
    if (!tok) throw new Error("unexpected end of expression");

    if (tok.type === "number" || tok.type === "string") {
      return { kind: "literal", value: tok.value };
    }

    if (tok.type === "punct" && tok.value === "(") {
      const inner = parseOr();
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
          return { kind: "prop", name: argTok.value };
        }
        const args = parseArgList();
        return { kind: "call", name: lower, args };
      }

      if (lower === "true") return { kind: "literal", value: true };
      if (lower === "false") return { kind: "literal", value: false };
      if (lower === "null") return { kind: "literal", value: null };
      throw new Error(`unexpected identifier: ${tok.value}`);
    }

    throw new Error(`unexpected token: ${JSON.stringify(tok)}`);
  }

  const out = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`trailing tokens at ${pos}`);
  }
  return out;
}

function collectAstPropRefs(node: FormulaAst, out: Set<string>): void {
  switch (node.kind) {
    case "prop":
      out.add(node.name);
      return;
    case "unary":
      collectAstPropRefs(node.arg, out);
      return;
    case "binary":
      collectAstPropRefs(node.left, out);
      collectAstPropRefs(node.right, out);
      return;
    case "call":
      for (const a of node.args) collectAstPropRefs(a, out);
      return;
    case "literal":
      return;
  }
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

function formatFormulaScalar(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (isDateFieldValue(v)) return formatDateFieldValue(v);
  if (Array.isArray(v)) {
    return v.map((x) => (isDateFieldValue(x) ? formatDateFieldValue(x) : String(x))).join(", ");
  }
  return String(v);
}

function formatUtcYmd(d: Date): string {
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseFormulaDate(v: unknown): { date: Date; dateOnly: boolean } | null {
  if (v instanceof Date) {
    return Number.isFinite(v.getTime()) ? { date: v, dateOnly: false } : null;
  }
  const raw = isDateFieldValue(v) ? extractDateStart(v) : typeof v === "string" ? v.trim() : null;
  if (!raw) return null;
  const dateOnly = DATE_ONLY_RE.test(raw);
  const ms = parseDateComparableMs(raw);
  if (!Number.isFinite(ms)) return null;
  return { date: new Date(ms), dateOnly };
}

function normalizeDateUnit(unit: unknown): "years" | "months" | "weeks" | "days" | "hours" | "minutes" | "seconds" {
  const raw = typeof unit === "string" ? unit.trim() : "";
  if (raw === "M") return "months";
  if (raw === "m") return "minutes";
  switch (raw.toLowerCase()) {
    case "y":
    case "year":
    case "years":
      return "years";
    case "month":
    case "months":
      return "months";
    case "w":
    case "week":
    case "weeks":
      return "weeks";
    case "d":
    case "day":
    case "days":
      return "days";
    case "h":
    case "hour":
    case "hours":
      return "hours";
    case "min":
    case "minute":
    case "minutes":
      return "minutes";
    case "s":
    case "sec":
    case "second":
    case "seconds":
      return "seconds";
    default:
      throw new Error(`unsupported date unit: ${raw || String(unit)}`);
  }
}

function computeDateBetween(a: Date, b: Date, unit: ReturnType<typeof normalizeDateUnit>): number {
  const diffMs = a.getTime() - b.getTime();
  switch (unit) {
    case "seconds":
      return Math.trunc(diffMs / 1_000);
    case "minutes":
      return Math.trunc(diffMs / 60_000);
    case "hours":
      return Math.trunc(diffMs / 3_600_000);
    case "days":
      return Math.trunc(diffMs / 86_400_000);
    case "weeks":
      return Math.trunc(diffMs / (7 * 86_400_000));
    case "months": {
      let months = (a.getUTCFullYear() - b.getUTCFullYear()) * 12 + (a.getUTCMonth() - b.getUTCMonth());
      const anchor = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + months, b.getUTCDate(), b.getUTCHours(), b.getUTCMinutes(), b.getUTCSeconds(), b.getUTCMilliseconds()));
      if (diffMs >= 0 && anchor.getTime() > a.getTime()) months -= 1;
      else if (diffMs < 0 && anchor.getTime() < a.getTime()) months += 1;
      return months;
    }
    case "years": {
      let years = a.getUTCFullYear() - b.getUTCFullYear();
      const anchor = new Date(Date.UTC(b.getUTCFullYear() + years, b.getUTCMonth(), b.getUTCDate(), b.getUTCHours(), b.getUTCMinutes(), b.getUTCSeconds(), b.getUTCMilliseconds()));
      if (diffMs >= 0 && anchor.getTime() > a.getTime()) years -= 1;
      else if (diffMs < 0 && anchor.getTime() < a.getTime()) years += 1;
      return years;
    }
  }
}

function computeDateAdd(
  parsed: { date: Date; dateOnly: boolean },
  amount: number,
  unit: ReturnType<typeof normalizeDateUnit>,
): string {
  const dt = new Date(parsed.date.getTime());
  switch (unit) {
    case "years":
      dt.setUTCFullYear(dt.getUTCFullYear() + Math.trunc(amount));
      break;
    case "months":
      dt.setUTCMonth(dt.getUTCMonth() + Math.trunc(amount));
      break;
    case "weeks":
      dt.setTime(dt.getTime() + amount * 7 * 86_400_000);
      break;
    case "days":
      dt.setTime(dt.getTime() + amount * 86_400_000);
      break;
    case "hours":
      dt.setTime(dt.getTime() + amount * 3_600_000);
      break;
    case "minutes":
      dt.setTime(dt.getTime() + amount * 60_000);
      break;
    case "seconds":
      dt.setTime(dt.getTime() + amount * 1_000);
      break;
  }
  const keepDateOnly =
    parsed.dateOnly && (unit === "years" || unit === "months" || unit === "weeks" || unit === "days");
  return keepDateOnly ? formatUtcYmd(dt) : dt.toISOString();
}

function formatDateByPattern(d: Date, pattern: string): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const year = String(d.getUTCFullYear()).padStart(4, "0");
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const mins = d.getUTCMinutes();
  const secs = d.getUTCSeconds();
  return pattern.replace(/YYYY|YY|MM|M|DD|D|HH|H|mm|m|ss|s/g, (tok) => {
    switch (tok) {
      case "YYYY":
        return year;
      case "YY":
        return year.slice(-2);
      case "MM":
        return pad2(month);
      case "M":
        return String(month);
      case "DD":
        return pad2(day);
      case "D":
        return String(day);
      case "HH":
        return pad2(hours);
      case "H":
        return String(hours);
      case "mm":
        return pad2(mins);
      case "m":
        return String(mins);
      case "ss":
        return pad2(secs);
      case "s":
        return String(secs);
      default:
        return tok;
    }
  });
}

function flattenNumbers(vals: unknown[]): number[] {
  const out: number[] = [];
  for (const v of vals) {
    if (Array.isArray(v)) {
      out.push(...flattenNumbers(v));
    } else if (v !== null && v !== undefined && v !== "") {
      out.push(toNum(v));
    }
  }
  return out;
}

function evaluateAst(node: FormulaAst, g: PropGetter, now: Date): unknown {
  switch (node.kind) {
    case "literal":
      return node.value;

    case "prop":
      return g(node.name);

    case "unary": {
      const val = evaluateAst(node.arg, g, now);
      if (node.op === "!") return !isTruthy(val);
      const num = toNum(val);
      return node.op === "-" ? -num : num;
    }

    case "binary": {
      if (node.op === "&&") {
        const left = evaluateAst(node.left, g, now);
        if (!isTruthy(left)) return false;
        return isTruthy(evaluateAst(node.right, g, now));
      }
      if (node.op === "||") {
        const left = evaluateAst(node.left, g, now);
        if (isTruthy(left)) return true;
        return isTruthy(evaluateAst(node.right, g, now));
      }
      const left = evaluateAst(node.left, g, now);
      const right = evaluateAst(node.right, g, now);
      switch (node.op) {
        case "==":
          return formulaValuesEqual(left, right);
        case "!=":
          return !formulaValuesEqual(left, right);
        case ">":
        case "<":
        case ">=":
        case "<=": {
          const lv = asComparable(left);
          const rv = asComparable(right);
          if (!Number.isFinite(lv) || !Number.isFinite(rv)) return false;
          if (node.op === ">") return lv > rv;
          if (node.op === "<") return lv < rv;
          if (node.op === ">=") return lv >= rv;
          return lv <= rv;
        }
        case "+": {
          if (typeof left === "string" || typeof right === "string") {
            return formatFormulaScalar(left) + formatFormulaScalar(right);
          }
          return toNum(left) + toNum(right);
        }
        case "-":
          return toNum(left) - toNum(right);
        case "*":
          return toNum(left) * toNum(right);
        case "/": {
          const lv = toNum(left);
          const rv = toNum(right);
          if (rv === 0) throw new Error("div by zero");
          return lv / rv;
        }
        case "%": {
          const lv = toNum(left);
          const rv = toNum(right);
          if (rv === 0) throw new Error("mod by zero");
          return lv % rv;
        }
        default:
          throw new Error(`unknown operator: ${node.op}`);
      }
    }

    case "call": {
      const fn = node.name;
      // 短路控制流函数
      if (fn === "if") {
        if (node.args.length < 2) return null;
        const cond = evaluateAst(node.args[0]!, g, now);
        return isTruthy(cond)
          ? evaluateAst(node.args[1]!, g, now)
          : node.args.length >= 3
            ? evaluateAst(node.args[2]!, g, now)
            : null;
      }
      if (fn === "and") {
        for (const arg of node.args) {
          if (!isTruthy(evaluateAst(arg, g, now))) return false;
        }
        return true;
      }
      if (fn === "or") {
        for (const arg of node.args) {
          if (isTruthy(evaluateAst(arg, g, now))) return true;
        }
        return false;
      }

      const args = node.args.map((a) => evaluateAst(a, g, now));
      switch (fn) {
        case "not":
          if (args.length !== 1) throw new Error("not expects 1 arg");
          return !isTruthy(args[0]);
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
          return args.map(formatFormulaScalar).join("");
        case "now":
          return now.toISOString();
        case "today":
          return formatUtcYmd(now);
        case "datebetween": {
          if (args.length !== 3) throw new Error("dateBetween expects 3 args");
          const d1 = parseFormulaDate(args[0]);
          const d2 = parseFormulaDate(args[1]);
          if (!d1 || !d2) throw new Error("dateBetween expects valid dates");
          return computeDateBetween(d1.date, d2.date, normalizeDateUnit(args[2]));
        }
        case "dateadd": {
          if (args.length !== 3) throw new Error("dateAdd expects 3 args");
          const d = parseFormulaDate(args[0]);
          if (!d) throw new Error("dateAdd expects a valid date");
          const amount = toNum(args[1]);
          return computeDateAdd(d, amount, normalizeDateUnit(args[2]));
        }
        case "formatdate": {
          if (args.length < 1 || args.length > 2) throw new Error("formatDate expects 1 or 2 args");
          const d = parseFormulaDate(args[0]);
          if (!d) throw new Error("formatDate expects a valid date");
          const fmt = args.length === 2 && typeof args[1] === "string" ? args[1] : "YYYY-MM-DD";
          return formatDateByPattern(d.date, fmt);
        }
        case "length": {
          if (args.length !== 1) throw new Error("length expects 1 arg");
          const v = args[0];
          if (v === null || v === undefined) return 0;
          if (Array.isArray(v)) return v.length;
          return formatFormulaScalar(v).length;
        }
        case "lower":
          if (args.length !== 1) throw new Error("lower expects 1 arg");
          return formatFormulaScalar(args[0]).toLowerCase();
        case "upper":
          if (args.length !== 1) throw new Error("upper expects 1 arg");
          return formatFormulaScalar(args[0]).toUpperCase();
        case "contains": {
          if (args.length !== 2) throw new Error("contains expects 2 args");
          const haystack = args[0];
          const needle = formatFormulaScalar(args[1]);
          if (Array.isArray(haystack)) {
            return haystack.some((item) => formatFormulaScalar(item).includes(needle));
          }
          if (haystack === null || haystack === undefined) return false;
          return formatFormulaScalar(haystack).includes(needle);
        }
        case "replace": {
          if (args.length !== 3) throw new Error("replace expects 3 args");
          return formatFormulaScalar(args[0]).replace(formatFormulaScalar(args[1]), formatFormulaScalar(args[2]));
        }
        case "replaceall": {
          if (args.length !== 3) throw new Error("replaceAll expects 3 args");
          return formatFormulaScalar(args[0]).replaceAll(formatFormulaScalar(args[1]), formatFormulaScalar(args[2]));
        }
        case "round": {
          if (args.length < 1 || args.length > 2) throw new Error("round expects 1 or 2 args");
          const v = toNum(args[0]);
          if (args.length === 2 && args[1] !== null && args[1] !== undefined) {
            const digits = Math.max(0, Math.min(10, Math.trunc(toNum(args[1]))));
            const factor = 10 ** digits;
            return Math.round(v * factor) / factor;
          }
          return Math.round(v);
        }
        case "floor":
          if (args.length !== 1) throw new Error("floor expects 1 arg");
          return Math.floor(toNum(args[0]));
        case "ceil":
          if (args.length !== 1) throw new Error("ceil expects 1 arg");
          return Math.ceil(toNum(args[0]));
        case "abs":
          if (args.length !== 1) throw new Error("abs expects 1 arg");
          return Math.abs(toNum(args[0]));
        case "min": {
          const nums = flattenNumbers(args);
          return nums.length > 0 ? Math.min(...nums) : null;
        }
        case "max": {
          const nums = flattenNumbers(args);
          return nums.length > 0 ? Math.max(...nums) : null;
        }
        default:
          throw new Error(`unknown function: ${fn}`);
      }
    }
  }
}

const MAX_FORMULA_PASSES = 4;

/**
 * 对单行记录批量求值所有 formula 字段：
 * - 支持 `prop("字段显示名")` 自动回退匹配 `field.name`；
 * - 静态检测公式间循环引用（标记 `公式存在循环引用`）；
 * - 最多 4 轮多阶段求值，支持公式链式引用其他公式列；
 * - 有语法或运行时错误时，记录在 `formulaErrors[fieldId]`，而不是静默吞掉。
 */
export function evaluateFormulaFields(
  fields: readonly Field[],
  baseProps: Record<string, unknown>,
  opts: { title?: string; now?: Date } = {},
): { props: Record<string, unknown>; formulaErrors?: Record<string, string> } {
  const formulaFields = fields.filter((f) => f.type === "formula" && f.formula);
  if (formulaFields.length === 0) return { props: baseProps };

  const idSet = new Set(fields.map((f) => f.id));
  const nameToId = new Map<string, string>();
  for (const f of fields) {
    if (!nameToId.has(f.name)) nameToId.set(f.name, f.id);
  }
  const formulaIdSet = new Set(formulaFields.map((f) => f.id));

  // 解析依赖图（提前捕获语法错与循环引用）
  const deps = new Map<string, Set<string>>();
  const parseErrors = new Map<string, string>();
  for (const f of formulaFields) {
    const depSet = new Set<string>();
    try {
      const trimmed = f.formula!.trim();
      if (trimmed) {
        const ast = parseFormulaAst(trimmed);
        const refs = new Set<string>();
        collectAstPropRefs(ast, refs);
        for (const ref of refs) {
          const targetId = idSet.has(ref) ? ref : nameToId.get(ref);
          if (targetId && formulaIdSet.has(targetId)) {
            depSet.add(targetId);
          }
        }
      }
    } catch (err) {
      parseErrors.set(f.id, err instanceof Error ? err.message : String(err));
    }
    deps.set(f.id, depSet);
  }

  // DFS 循环引用检测：环上以及依赖环的公式都标记循环引用错误
  const cyclic = new Set<string>();
  const state = new Map<string, "visiting" | "done">();
  function detectCycle(id: string): boolean {
    if (cyclic.has(id)) return true;
    const st = state.get(id);
    if (st === "visiting") {
      cyclic.add(id);
      return true;
    }
    if (st === "done") return false;
    state.set(id, "visiting");
    let hitsCycle = false;
    for (const dep of deps.get(id) ?? []) {
      if (dep === id || detectCycle(dep)) {
        hitsCycle = true;
      }
    }
    state.set(id, "done");
    if (hitsCycle) cyclic.add(id);
    return hitsCycle;
  }
  for (const f of formulaFields) detectCycle(f.id);

  const props: Record<string, unknown> = { ...baseProps };
  const formulaErrors: Record<string, string> = {};
  const now = opts.now ?? new Date();

  const resolveProp: PropGetter = (key) => {
    if (Object.prototype.hasOwnProperty.call(props, key)) return props[key];
    if (!idSet.has(key)) {
      const mappedId = nameToId.get(key);
      if (mappedId && Object.prototype.hasOwnProperty.call(props, mappedId)) {
        return props[mappedId];
      }
    }
    if (key === "title" && opts.title !== undefined) return opts.title;
    return undefined;
  };

  for (const f of formulaFields) {
    if (parseErrors.has(f.id)) {
      props[f.id] = null;
      formulaErrors[f.id] = parseErrors.get(f.id)!;
    } else if (cyclic.has(f.id)) {
      props[f.id] = null;
      formulaErrors[f.id] = "公式存在循环引用";
    }
  }

  const activeFields = formulaFields.filter((f) => !parseErrors.has(f.id) && !cyclic.has(f.id));
  for (let pass = 0; pass < MAX_FORMULA_PASSES && activeFields.length > 0; pass++) {
    let changed = false;
    for (const f of activeFields) {
      const res = evalFormulaWithDiagnostics(f.formula!, resolveProp, now);
      const prevVal = props[f.id];
      const prevErr = formulaErrors[f.id];
      props[f.id] = res.value;
      if (res.error) {
        formulaErrors[f.id] = res.error;
      } else {
        delete formulaErrors[f.id];
      }
      if (!Object.is(prevVal, res.value) || prevErr !== res.error) {
        changed = true;
      }
    }
    if (!changed) break;
  }

  return Object.keys(formulaErrors).length > 0 ? { props, formulaErrors } : { props };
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

/* --------------------------- collection.query & views --------------------------- */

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

export const RELATIVE_DATE_TOKENS = [
  "$today",
  "$past_7_days",
  "$next_7_days",
  "$this_month",
] as const;
export type RelativeDateToken = (typeof RELATIVE_DATE_TOKENS)[number];

export const VIEW_LAYOUTS = [
  "table",
  "kanban",
  "calendar",
  "list",
  "gallery",
  "timeline",
] as const;
export type ViewLayout = (typeof VIEW_LAYOUTS)[number];

export const FilterSchema = z.object({
  id: z.string().max(64).optional(),
  field: z.string(),
  op: z.enum(FILTER_OPS),
  value: z.unknown().optional(),
});

const SortSchema = z.object({
  field: z.string(),
  dir: z.enum(["asc", "desc"]).default("asc"),
});

export type Filter = z.output<typeof FilterSchema>;

export interface FilterGroup {
  combinator: "and" | "or";
  rules: Array<Filter | FilterGroup>;
}

const FilterGroupLeafSchema = z.object({
  combinator: z.enum(["and", "or"]),
  rules: z.array(FilterSchema).max(50),
});

const FilterGroupLevel2Schema = z.object({
  combinator: z.enum(["and", "or"]),
  rules: z.array(z.union([FilterSchema, FilterGroupLeafSchema])).max(50),
});

export const FilterGroupSchema: z.ZodType<FilterGroup> = z.object({
  combinator: z.enum(["and", "or"]),
  rules: z.array(z.union([FilterSchema, FilterGroupLevel2Schema])).max(50),
}) as z.ZodType<FilterGroup>;

export const SavedViewSpecSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  layout: z.enum(VIEW_LAYOUTS),
  filters: z.array(FilterSchema).max(50).optional(),
  filterGroup: FilterGroupSchema.optional(),
  sorts: z.array(SortSchema).max(10).optional(),
  groupBy: z.string().max(64).nullable().optional(),
  visibleFields: z.array(z.string().max(64)).max(100).optional(),
  cardCoverField: z.string().max(64).nullable().optional(),
  dateField: z.string().max(64).nullable().optional(),
  endDateField: z.string().max(64).nullable().optional(),
  calculations: z.record(z.string(), z.string()).optional(),
  columnWidths: z.record(z.string(), z.number()).optional(),
  hideEmpty: z.boolean().optional(),
});
export type SavedViewSpec = z.output<typeof SavedViewSpecSchema>;

/**
 * 解析相对日期标记（"$today" | "$past_7_days" | "$next_7_days" | "$this_month"）为 UTC 时间范围。
 */
export function resolveRelativeDateRange(
  raw: unknown,
  now: Date = new Date(),
): { startMs: number; endMs: number; ymd: string } | null {
  if (typeof raw !== "string") return null;
  const token = raw.trim();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  const dayMs = 86_400_000;
  const todayStart = Date.UTC(y, m, d, 0, 0, 0, 0);
  const todayEnd = todayStart + dayMs - 1;
  const ymd = formatUtcYmd(now);

  switch (token) {
    case "$today":
      return { startMs: todayStart, endMs: todayEnd, ymd };
    case "$past_7_days":
      return { startMs: todayStart - 7 * dayMs, endMs: todayEnd, ymd };
    case "$next_7_days":
      return { startMs: todayStart, endMs: todayStart + 8 * dayMs - 1, ymd };
    case "$this_month": {
      const monthStart = Date.UTC(y, m, 1, 0, 0, 0, 0);
      const monthEnd = Date.UTC(y, m + 1, 1, 0, 0, 0, 0) - 1;
      return { startMs: monthStart, endMs: monthEnd, ymd };
    }
    default:
      return null;
  }
}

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

const DECIMAL_NUMBER = /^-?[0-9]+(\.[0-9]+)?$/;

function normalizeStoredNumber(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return DECIMAL_NUMBER.test(trimmed) ? Number(trimmed) : trimmed;
}

function trimmedNumberText(key: string): string {
  // PostgreSQL btrim defaults to ASCII space. Use the same whitespace set as String.trim().
  return `btrim(props->>${key}, U&'\\0009\\000A\\000B\\000C\\000D\\0020\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF')`;
}

/** 在内存里判断一条记录是否命中筛选（支持相对日期值 $today / $past_7_days / $next_7_days / $this_month）。 */
export function matchesFilter(
  rec: Record<string, unknown>,
  f: Filter,
  now: Date = new Date(),
  fieldType?: FieldType,
): boolean {
  const rawValue = rec[f.field];
  const v = fieldType === "number" ? normalizeStoredNumber(rawValue) : rawValue;
  const dateStart = isDateFieldValue(v) ? extractDateStart(v) : null;
  const empty =
    v === undefined ||
    v === null ||
    v === "" ||
    (Array.isArray(v) && v.length === 0) ||
    (isDateFieldValue(v) && !dateStart);

  const dateComparison = !fieldType || ["date", "createdTime", "lastEditedTime", "formula", "rollup"].includes(fieldType);
  const relDate = dateComparison ? resolveRelativeDateRange(f.value, now) : null;

  switch (f.op) {
    case "empty":
    case "is_empty":
      return empty;
    case "notEmpty":
    case "is_not_empty":
      return !empty;
    case "eq": {
      if (empty || f.value === null || f.value === undefined) return false;
      if (relDate) {
        const a = asComparable(v);
        return Number.isFinite(a) && a >= relDate.startMs && a <= relDate.endMs;
      }
      if (dateComparison && isDateValueOrString(v) && isDateValueOrString(f.value)) {
        return dateValuesEqual(v, f.value);
      }
      return String(v) === String(f.value);
    }
    case "neq": {
      if (empty) return String(f.value ?? "") !== "";
      if (relDate) {
        const a = asComparable(v);
        if (!Number.isFinite(a)) return true;
        return a < relDate.startMs || a > relDate.endMs;
      }
      if (dateComparison && isDateValueOrString(v) && isDateValueOrString(f.value)) {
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
        : list.some((item) => {
            const itemRel = dateComparison ? resolveRelativeDateRange(item, now) : null;
            if (itemRel) {
              const a = asComparable(v);
              return Number.isFinite(a) && a >= itemRel.startMs && a <= itemRel.endMs;
            }
            if (isDateFieldValue(v)) return dateValuesEqual(v, item);
            return String(v) === item;
          });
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
      if (!Number.isFinite(a)) return false;
      if (relDate) {
        if (f.op === "gt") return a > relDate.endMs;
        if (f.op === "lt") return a < relDate.startMs;
        if (f.op === "gte") return a >= relDate.startMs;
        return a <= relDate.endMs;
      }
      const b = asComparable(f.value);
      if (!Number.isFinite(b)) return false;
      if (f.op === "gt") return a > b;
      if (f.op === "lt") return a < b;
      if (f.op === "gte") return a >= b;
      return a <= b;
    }
  }
}

function isFilterGroupNode(item: Filter | FilterGroup): item is FilterGroup {
  return "combinator" in item && Array.isArray(item.rules);
}

/** 递归评估嵌套 AND/OR 筛选条件组 */
export function matchesFilterGroup(
  rec: Record<string, unknown>,
  group: FilterGroup,
  now: Date = new Date(),
  depth = 0,
  fieldById?: ReadonlyMap<string, Field>,
): boolean {
  if (depth > 6) return true;
  if (!group.rules || group.rules.length === 0) return true;
  if (group.combinator === "or") {
    return group.rules.some((item) =>
      isFilterGroupNode(item) ? matchesFilterGroup(rec, item, now, depth + 1, fieldById) : matchesFilter(rec, item, now, fieldById?.get(item.field)?.type),
    );
  }
  return group.rules.every((item) =>
    isFilterGroupNode(item) ? matchesFilterGroup(rec, item, now, depth + 1, fieldById) : matchesFilter(rec, item, now, fieldById?.get(item.field)?.type),
  );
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
  return String(aVal).localeCompare(String(bVal), "zh-Hans-CN", { numeric: true });
}

/** 填充系统派生字段（createdTime / createdBy / lastEditedTime / lastEditedBy / uniqueId） */
export function populateSystemFields(
  fields: readonly Field[],
  row: RecordView,
  seqNum?: number,
): Record<string, unknown> {
  const systemFields = fields.filter((f) => isSystemFieldType(f.type));
  if (systemFields.length === 0) return row.props;
  const extra: Record<string, unknown> = {};
  for (const f of systemFields) {
    switch (f.type) {
      case "createdTime":
        extra[f.id] = row.createdAt ?? row.updatedAt;
        break;
      case "lastEditedTime":
        extra[f.id] = row.updatedAt;
        break;
      case "createdBy":
        extra[f.id] = row.createdBy;
        break;
      case "lastEditedBy":
        extra[f.id] = row.updatedBy;
        break;
      case "uniqueId": {
        const prefix = f.uniqueIdPrefix ?? "ID-";
        const n = seqNum ?? 1;
        extra[f.id] = `${prefix}${n}`;
        break;
      }
    }
  }
  return { ...row.props, ...extra };
}

async function enrichRecordsWithDerived(
  c: import("pg").PoolClient,
  ctx: OpContext,
  fields: Field[],
  inputRows: RecordView[],
  opts: { hydrateFiles?: boolean; seqById?: ReadonlyMap<string, number>; now?: Date } = {},
): Promise<{ rows: RecordView[]; relationTitles: Record<string, string> }> {
  const workspaceId = ctx.principal.workspace_id;
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  let rows = inputRows;
  const now = opts.now ?? new Date();

  // 1. 填充内置系统元数据字段（先于 rollup / formula，使公式也可直接引用系统列）
  const hasSystem = fields.some((f) => isSystemFieldType(f.type));
  if (hasSystem && rows.length > 0) {
    rows = rows.map((row) => ({
      ...row,
      props: populateSystemFields(fields, row, opts.seqById?.get(row.id)),
    }));
  }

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
            and ${allSubjectsViewNodeSql(subjectParams(subjects, 3), "n")}`,
        [workspaceId, [...targetIds], ...subjects],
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

  // 2. 计算 formula 字段（只读，不落库；支持显示名查找、最多 4 轮链式求值、循环保护与错误诊断）
  const hasFormula = fields.some((f) => f.type === "formula" && f.formula);
  if (hasFormula && rows.length > 0) {
    rows = rows.map((row) => {
      const evaluated = evaluateFormulaFields(fields, row.props, { title: row.title, now });
      return evaluated.formulaErrors
        ? { ...row, props: evaluated.props, _formulaErrors: evaluated.formulaErrors }
        : { ...row, props: evaluated.props };
    });
  }

  // 3. 文件字段存的是 id 数组，输出前补全成元数据（按需推迟到分页切片之后执行）
  if (opts.hydrateFiles !== false) {
    rows = await hydrateFileFields(c, workspaceId, fields, rows);
  }
  return { rows, relationTitles };
}

type RecordListRow = Pick<
  NodeRow,
  "id" | "parent_id" | "title" | "props" | "tags" | "sort_key" | "created_by" | "updated_by" | "created_at" | "updated_at"
> & { seq_num?: number };

const RECORD_SELECT_COLS =
  "id, parent_id, title, props, tags, sort_key, created_by, updated_by, created_at, updated_at";

function parseOffsetCursor(cursor?: string): number {
  if (!cursor) return 0;
  if (cursor.startsWith("offset:")) {
    const n = Number.parseInt(cursor.slice("offset:".length), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  return 0;
}

/* --------------------- 参数化 SQL 下推（简单标量筛选与排序） --------------------- */

const SQL_STRING_SCALAR_TYPES = new Set<FieldType>(["text", "url", "person", "select", "status"]);

function normalizeFilter(filter: Filter, field?: Field): Filter {
  if (!field || !["eq", "neq", "in", "not_in", "gt", "lt", "gte", "lte"].includes(filter.op)) return filter;
  const normalize = (value: unknown): unknown => {
    if (value === null || value === undefined || value === "") return value;
    if (field.type === "number") return normalizeFieldValue(field, value);
    if (field.type === "checkbox") {
      return normalizeFieldValue(field, value === "true" ? true : value === "false" ? false : value);
    }
    return value;
  };
  const value = filter.op === "in" || filter.op === "not_in"
    ? toFilterList(filter.value).map(normalize) : normalize(filter.value);
  return { ...filter, value };
}

function normalizeFilterGroup(group: FilterGroup, fields: ReadonlyMap<string, Field>, depth = 0): FilterGroup {
  if (depth > 6) return group;
  return { ...group, rules: group.rules.map((item) => isFilterGroupNode(item)
    ? normalizeFilterGroup(item, fields, depth + 1) : normalizeFilter(item, fields.get(item.field))) };
}

function tryBuildLeafSqlFilter(
  f: Filter,
  fieldById: ReadonlyMap<string, Field>,
  params: unknown[],
): string | null {
  const field = fieldById.get(f.field);
  if (!field) return null;

  const pushParam = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  // 系统作者列（纯文本标量）
  if (field.type === "createdBy" || field.type === "lastEditedBy") {
    const col = field.type === "createdBy" ? "created_by" : "updated_by";
    return buildStringSqlCondition(col, f, pushParam);
  }

  if (SQL_STRING_SCALAR_TYPES.has(field.type)) {
    const keyP = pushParam(field.id);
    const expr = `(props->>${keyP})`;
    return buildStringSqlCondition(expr, f, pushParam);
  }

  if (field.type === "number") {
    const keyP = pushParam(field.id);
    const rawExpr = trimmedNumberText(keyP);
    const numExpr = `(case when jsonb_typeof(props->${keyP}) = 'number' then (${rawExpr})::double precision when ${rawExpr} ~ '${DECIMAL_NUMBER.source}' then (${rawExpr})::double precision end)`;
    switch (f.op) {
      case "empty":
      case "is_empty":
        return `(${rawExpr} is null or ${rawExpr} = '')`;
      case "notEmpty":
      case "is_not_empty":
        return `(${rawExpr} is not null and ${rawExpr} <> '')`;
      case "eq":
      case "neq":
      case "gt":
      case "lt":
      case "gte":
      case "lte": {
        if (typeof f.value !== "number") return null;
        const n = f.value;
        const valP = pushParam(n);
        if (f.op === "eq") return `(${numExpr} = ${valP}::double precision)`;
        if (f.op === "neq") return `(${numExpr} is null or ${numExpr} <> ${valP}::double precision)`;
        if (f.op === "gt") return `(${numExpr} > ${valP}::double precision)`;
        if (f.op === "lt") return `(${numExpr} < ${valP}::double precision)`;
        if (f.op === "gte") return `(${numExpr} >= ${valP}::double precision)`;
        return `(${numExpr} <= ${valP}::double precision)`;
      }
      default:
        return null;
    }
  }

  if (field.type === "checkbox") {
    const keyP = pushParam(field.id);
    const rawExpr = `(props->>${keyP})`;
    switch (f.op) {
      case "empty":
      case "is_empty":
        return `(${rawExpr} is null)`;
      case "notEmpty":
      case "is_not_empty":
        return `(${rawExpr} is not null)`;
      case "eq": {
        const target = f.value === true || f.value === "true" ? "true" : f.value === false || f.value === "false" ? "false" : null;
        if (!target) return null;
        return `(${rawExpr} = ${pushParam(target)})`;
      }
      case "neq": {
        const target = f.value === true || f.value === "true" ? "true" : f.value === false || f.value === "false" ? "false" : null;
        if (!target) return null;
        return `(${rawExpr} is null or ${rawExpr} <> ${pushParam(target)})`;
      }
      default:
        return null;
    }
  }

  return null;
}

function buildStringSqlCondition(
  expr: string,
  f: Filter,
  pushParam: (val: unknown) => string,
): string | null {
  switch (f.op) {
    case "empty":
    case "is_empty":
      return `(${expr} is null or ${expr} = '')`;
    case "notEmpty":
    case "is_not_empty":
      return `(${expr} is not null and ${expr} <> '')`;
    case "eq": {
      if (f.value === null || f.value === undefined) return `${expr} is null and false`;
      const s = String(f.value);
      return `(${expr} is not null and ${expr} <> '' and ${expr} = ${pushParam(s)})`;
    }
    case "neq": {
      const s = String(f.value ?? "");
      if (s === "") return `(${expr} is not null and ${expr} <> '')`;
      return `(${expr} is null or ${expr} = '' or ${expr} <> ${pushParam(s)})`;
    }
    case "contains": {
      const s = String(f.value ?? "");
      if (s === "") return `(${expr} is not null and ${expr} <> '')`;
      return `(${expr} is not null and ${expr} <> '' and strpos(${expr}, ${pushParam(s)}) > 0)`;
    }
    case "notContains": {
      const s = String(f.value ?? "");
      if (s === "") return `(${expr} is null or ${expr} = '')`;
      return `(${expr} is null or ${expr} = '' or strpos(${expr}, ${pushParam(s)}) = 0)`;
    }
    case "in": {
      const list = toFilterList(f.value);
      if (list.length === 0) return `${expr} is null and false`;
      return `(${expr} is not null and ${expr} <> '' and ${expr} = any(${pushParam(list)}::text[]))`;
    }
    case "not_in": {
      const list = toFilterList(f.value);
      if (list.length === 0) return `(${expr} is null or true)`;
      return `(${expr} is null or ${expr} = '' or not (${expr} = any(${pushParam(list)}::text[])))`;
    }
    default:
      return null;
  }
}

function tryBuildSqlFilterGroup(
  group: FilterGroup,
  fieldById: ReadonlyMap<string, Field>,
  params: unknown[],
  depth = 0,
): string | null {
  if (depth > 6) return null;
  if (!group.rules || group.rules.length === 0) return "(true)";
  const snapshotLen = params.length;
  const parts: string[] = [];
  for (const item of group.rules) {
    const sql = isFilterGroupNode(item)
      ? tryBuildSqlFilterGroup(item, fieldById, params, depth + 1)
      : tryBuildLeafSqlFilter(item, fieldById, params);
    if (!sql) {
      params.length = snapshotLen;
      return null;
    }
    parts.push(sql);
  }
  const joiner = group.combinator === "or" ? " or " : " and ";
  return `(${parts.join(joiner)})`;
}

function tryBuildSqlOrderBy(
  sorts: ReadonlyArray<{ field: string; dir: "asc" | "desc" }>,
  fieldById: ReadonlyMap<string, Field>,
  params: unknown[],
): string | null {
  if (sorts.length === 0) return 'sort_key collate "C" asc, id asc';
  const snapshotLen = params.length;
  const clauses: string[] = [];

  const pushParam = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  for (const s of sorts) {
    const field = fieldById.get(s.field);
    if (!field) {
      params.length = snapshotLen;
      return null;
    }
    const dir = s.dir === "desc" ? "desc" : "asc";
    if (field.type === "number") {
      const keyP = pushParam(field.id);
      const rawExpr = trimmedNumberText(keyP);
      const numExpr = `(case when jsonb_typeof(props->${keyP}) = 'number' then (${rawExpr})::double precision when ${rawExpr} ~ '${DECIMAL_NUMBER.source}' then (${rawExpr})::double precision end)`;
      clauses.push(`${numExpr} ${dir} nulls last`);
    } else if (SQL_STRING_SCALAR_TYPES.has(field.type)) {
      const keyP = pushParam(field.id);
      clauses.push(`nullif(props->>${keyP}, '') collate "C" ${dir} nulls last`);
    } else if (field.type === "checkbox") {
      const keyP = pushParam(field.id);
      clauses.push(
        `(case when props->>${keyP} = 'true' then 1 when props->>${keyP} = 'false' then 0 end) ${dir} nulls last`,
      );
    } else if (field.type === "createdTime") {
      clauses.push(`date_trunc('milliseconds', created_at) ${dir} nulls last`);
    } else if (field.type === "lastEditedTime") {
      clauses.push(`date_trunc('milliseconds', updated_at) ${dir} nulls last`);
    } else if (field.type === "createdBy") {
      clauses.push(`nullif(created_by, '') collate "C" ${dir} nulls last`);
    } else if (field.type === "lastEditedBy") {
      clauses.push(`nullif(updated_by, '') collate "C" ${dir} nulls last`);
    } else {
      params.length = snapshotLen;
      return null;
    }
  }

  clauses.push('sort_key collate "C" asc', "id asc");
  return clauses.join(", ");
}

async function computeSingleRecordSeqNum(
  c: import("pg").PoolClient,
  collectionId: string,
  recordId: string,
): Promise<number> {
  const res = await c.query<{ n: string }>(
    `select count(*)::text as n from nodes n join nodes target on target.id = $2
      where n.parent_id = $1 and n.type = 'record' and n.deleted_at is null
        and (n.created_at, n.id) <= (target.created_at, target.id)`,
    [collectionId, recordId],
  );
  return Math.max(1, Number(res.rows[0]?.n ?? 1));
}

export const collectionQuery = defineOp({
  name: "collection.query",
  title: "查询集合记录",
  description:
    "读取集合（collection）的字段定义、持久化视图列表与一页记录。可按字段筛选（支持扁平 filters 与嵌套 AND/OR filterGroup、相对日期）、排序，也可指定 recordId 精确获取单条已派生记录。" +
    "用于表格/看板/日历/列表/画廊/时间线视图，也是 Agent 读取结构化数据的入口。分页按游标（nextCursor），不要把 limit 调大当全量用。" +
    "只读操作。",
  input: z.object({
    collectionId: z.string(),
    recordId: z.string().optional().describe("可选：仅查询指定单条记录并附带字段 schema 与派生列"),
    filters: z.array(FilterSchema).max(20).optional(),
    filterGroup: FilterGroupSchema.optional().describe("可选：嵌套 AND/OR 筛选条件组，与 filters 可叠加"),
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
    savedViews: z.array(SavedViewSpecSchema).optional(),
    relationTitles: z.record(z.string(), z.string()).optional(),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const { fields, templates, savedViews } = await loadCollection(c, input.collectionId);
    const hasUniqueId = fields.some((f) => f.type === "uniqueId");
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const tagPolicy = nodeTagsAllowedSql(subjects.map((_, i) => `$${i + 2}`), "n");
    const collectionParams = [input.collectionId, ...subjects];

    // 单记录精确查询（O(1)，不受分页上限限制，供记录全页视图使用）
    if (input.recordId) {
      const singleRes = await c.query<RecordListRow>(
        `select ${RECORD_SELECT_COLS} from nodes n
          where id = $${collectionParams.length + 1} and parent_id = $1 and type = 'record' and deleted_at is null
            and ${tagPolicy} limit 1`,
        [...collectionParams, input.recordId],
      );
      const seqById = new Map<string, number>();
      if (hasUniqueId && singleRes.rows[0]) {
        const r = singleRes.rows[0];
        seqById.set(r.id, await computeSingleRecordSeqNum(c, input.collectionId, r.id));
      }
      const enriched = await enrichRecordsWithDerived(
        c,
        ctx,
        fields,
        singleRes.rows.map((r) => toRecordView(r)),
        { seqById },
      );
      return {
        fields,
        rows: enriched.rows,
        nextCursor: null,
        total: enriched.rows.length,
        templates,
        ...(savedViews ? { savedViews } : {}),
        relationTitles: enriched.relationTitles,
      };
    }

    const fieldById = new Map(fields.map((field) => [field.id, field]));
    const flatFilters = (input.filters ?? []).map((filter) => normalizeFilter(filter, fieldById.get(filter.field)));
    const filterGroup = input.filterGroup ? normalizeFilterGroup(input.filterGroup, fieldById) : undefined;
    const hasFilters = flatFilters.length > 0 || Boolean(filterGroup && filterGroup.rules.length > 0);
    const hasSorts = Boolean(input.sorts?.length);

    const buildFromSource = () =>
      hasUniqueId
        ? {
            cte: `with numbered as (
              select ${RECORD_SELECT_COLS}, n.workspace_id, n.space_id,
                     row_number() over (order by created_at asc, id asc)::int as seq_num
                from nodes n
               where parent_id = $1 and type = 'record' and deleted_at is null
            ) `,
            from: "numbered n",
            selectCols: `${RECORD_SELECT_COLS}, seq_num`,
            baseWhere: tagPolicy,
          }
        : {
            cte: "",
            from: "nodes n",
            selectCols: RECORD_SELECT_COLS,
            baseWhere: `parent_id = $1 and type = 'record' and deleted_at is null and ${tagPolicy}`,
          };

    // 无筛选无排序：走原生 sort_key keyset 分页，只查当前页（且不拉取 doc 大字段）
    if (!hasFilters && !hasSorts) {
      const src = buildFromSource();
      const cursorParam = collectionParams.length + 1;
      const res = await c.query<RecordListRow>(
        `${src.cte}select ${src.selectCols} from ${src.from}
          where ${src.baseWhere}
            and ($${cursorParam}::text is null or sort_key collate "C" > $${cursorParam})
          order by sort_key collate "C"
          limit $${cursorParam + 1}`,
        [...collectionParams, input.cursor ?? null, input.limit + 1],
      );

      const hasMore = res.rows.length > input.limit;
      const page = hasMore ? res.rows.slice(0, input.limit) : res.rows;
      const seqById = new Map<string, number>();
      if (hasUniqueId) {
        for (const r of page) {
          if (typeof r.seq_num === "number") seqById.set(r.id, r.seq_num);
        }
      }
      const enriched = await enrichRecordsWithDerived(
        c,
        ctx,
        fields,
        page.map((r) => toRecordView(r)),
        { seqById },
      );

      const countRes = await c.query<{ n: string }>(
        `select count(*)::text as n from nodes n where parent_id = $1 and type = 'record'
          and deleted_at is null and ${tagPolicy}`,
        collectionParams,
      );

      return {
        fields,
        rows: enriched.rows,
        nextCursor: hasMore ? (page[page.length - 1]?.sort_key ?? null) : null,
        total: Number(countRes.rows[0]?.n ?? 0),
        templates,
        ...(savedViews ? { savedViews } : {}),
        relationTitles: enriched.relationTitles,
      };
    }

    // 尝试将简单标量 JSONB 筛选与排序下推到 SQL，避免大集合把全量行拉入 Node 内存
    const sqlParams: unknown[] = [...collectionParams];
    const pushedWhereParts: string[] = [];
    const remainingFlatFilters: Filter[] = [];
    let remainingFilterGroup: FilterGroup | undefined = filterGroup;

    for (const f of flatFilters) {
      const snap = sqlParams.length;
      const cond = tryBuildLeafSqlFilter(f, fieldById, sqlParams);
      if (cond) {
        pushedWhereParts.push(cond);
      } else {
        sqlParams.length = snap;
        remainingFlatFilters.push(f);
      }
    }

    if (filterGroup && filterGroup.rules.length > 0) {
      const snap = sqlParams.length;
      const groupSql = tryBuildSqlFilterGroup(filterGroup, fieldById, sqlParams);
      if (groupSql) {
        pushedWhereParts.push(groupSql);
        remainingFilterGroup = undefined;
      } else {
        sqlParams.length = snap;
      }
    }

    const sortParamsStart = sqlParams.length;
    const sqlOrderBy = tryBuildSqlOrderBy(input.sorts ?? [], fieldById, sqlParams);
    const canFullSqlPushdown =
      remainingFlatFilters.length === 0 && !remainingFilterGroup && sqlOrderBy !== null;

    const src = buildFromSource();
    const fullWhereSql =
      pushedWhereParts.length > 0
        ? `${src.baseWhere} and ${pushedWhereParts.join(" and ")}`
        : src.baseWhere;

    if (canFullSqlPushdown) {
      const countParams = sqlParams.slice(0, sortParamsStart);
      const countRes = await c.query<{ n: string }>(
        `${src.cte}select count(*)::text as n from ${src.from} where ${fullWhereSql}`,
        countParams,
      );
      const total = Number(countRes.rows[0]?.n ?? 0);

      const offset = parseOffsetCursor(input.cursor);
      const pageParams = [...sqlParams, input.limit, offset];
      const limitP = `$${pageParams.length - 1}`;
      const offsetP = `$${pageParams.length}`;

      const pageRes = await c.query<RecordListRow>(
        `${src.cte}select ${src.selectCols} from ${src.from}
          where ${fullWhereSql}
          order by ${sqlOrderBy}
          limit ${limitP} offset ${offsetP}`,
        pageParams,
      );

      const seqById = new Map<string, number>();
      if (hasUniqueId) {
        for (const r of pageRes.rows) {
          if (typeof r.seq_num === "number") seqById.set(r.id, r.seq_num);
        }
      }

      const enrichedPage = await enrichRecordsWithDerived(
        c,
        ctx,
        fields,
        pageRes.rows.map((r) => toRecordView(r)),
        { seqById },
      );

      const nextOffset = offset + enrichedPage.rows.length;
      return {
        fields,
        rows: enrichedPage.rows,
        nextCursor: nextOffset < total ? `offset:${nextOffset}` : null,
        total,
        templates,
        ...(savedViews ? { savedViews } : {}),
        relationTitles: enrichedPage.relationTitles,
      };
    }

    // 含 formula / rollup / date / multiSelect 等需内存计算的筛选或排序：
    // 仍然复用已下推的标量预筛选（pre-filter）缩减候选集，再对候选集执行派生列求值、筛选、全局排序与分页。
    const preFilterParams = sqlParams.slice(0, sortParamsStart);
    const allRes = await c.query<RecordListRow>(
      `${src.cte}select ${src.selectCols} from ${src.from}
        where ${fullWhereSql}
        order by sort_key collate "C"`,
      preFilterParams,
    );

    const sortKeyById = new Map<string, string>();
    const seqById = new Map<string, number>();
    for (const r of allRes.rows) {
      sortKeyById.set(r.id, r.sort_key);
      if (typeof r.seq_num === "number") seqById.set(r.id, r.seq_num);
    }

    const now = new Date();
    const enrichedAll = await enrichRecordsWithDerived(
      c,
      ctx,
      fields,
      allRes.rows.map((r) => toRecordView(r)),
      { hydrateFiles: false, seqById, now },
    );

    let matched = enrichedAll.rows;
    for (const f of remainingFlatFilters) {
      matched = matched.filter((r) => matchesFilter(r.props, f, now, fieldById.get(f.field)?.type));
    }
    if (remainingFilterGroup && remainingFilterGroup.rules.length > 0) {
      matched = matched.filter((r) => matchesFilterGroup(r.props, remainingFilterGroup!, now, 0, fieldById));
    }

    const total = matched.length;

    if (hasSorts) {
      matched = [...matched].sort((a, b) => {
        for (const s of input.sorts ?? []) {
          const type = fieldById.get(s.field)?.type;
          const sortValue = type === "number" ? normalizeStoredNumber : (value: unknown) => value;
          const lhs = sortValue(a.props[s.field]);
          const rhs = sortValue(b.props[s.field]);
          const empty = (value: unknown) => value == null || value === "" || (isDateFieldValue(value) && !extractDateStart(value));
          if (empty(lhs) && empty(rhs)) continue;
          if (empty(lhs)) return 1;
          if (empty(rhs)) return -1;
          const text = type && (SQL_STRING_SCALAR_TYPES.has(type) || type === "createdBy" || type === "lastEditedBy");
          const comparison = text ? Buffer.compare(Buffer.from(String(lhs)), Buffer.from(String(rhs))) : compareValues(lhs, rhs);
          if (comparison !== 0) return s.dir === "asc" ? comparison : -comparison;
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
      ...(savedViews ? { savedViews } : {}),
      relationTitles: enrichedAll.relationTitles,
    };
  },
});

/* ---------------------------- 双向关联同步辅助 ---------------------------- */

function setRelationIds(props: Record<string, unknown>, fieldId: string, ids: string[]): void {
  if (ids.length === 0) delete props[fieldId];
  else props[fieldId] = ids.length === 1 ? ids[0] : ids;
}

export async function syncBidirectionalRelations(
  c: import("pg").PoolClient,
  ctx: OpContext,
  sourceRecordId: string,
  sourceCollectionId: string,
  fields: readonly Field[],
  beforeProps: Record<string, unknown>,
  afterProps: Record<string, unknown>,
  restoring = false,
): Promise<void> {
  const { id: actorId, workspace_id: workspaceId } = ctx.principal;
  const biFields = fields.filter(
    (f) => f.type === "relation" && f.bidirectional && f.relationTarget && f.syncedPropertyId,
  );
  if (biFields.length === 0) return;

  for (const f of biFields) {
    const beforeSet = new Set(extractRelationIds(beforeProps[f.id]));
    const afterSet = new Set(extractRelationIds(afterProps[f.id]));
    const added = [...afterSet].filter((id) => !beforeSet.has(id));
    const removed = [...beforeSet].filter((id) => !afterSet.has(id) && id !== sourceRecordId);
    if (added.length === 0 && removed.length === 0) continue;

    const targetColRes = await c.query<NodeRow>(
      "select * from nodes where id = $1 and workspace_id = $2 and type = 'collection' and deleted_at is null",
      [f.relationTarget, workspaceId],
    );
    const targetCol = targetColRes.rows[0];
    if (!targetCol) {
      if (!restoring) throw new AppError("bad_request", "双向关联的目标集合不存在");
      delete afterProps[f.id];
      continue;
    }
    const targetFields = SchemaSchema.safeParse(targetCol.props["schema"]).data?.fields ?? [];
    const inverseField = targetFields.find(
      (tf) => tf.id === f.syncedPropertyId && tf.type === "relation" && tf.bidirectional &&
        tf.relationTarget === sourceCollectionId && tf.syncedPropertyId === f.id,
    );
    if (!inverseField) {
      if (!restoring) throw new AppError("conflict", "双向关联的反向字段不存在或已变更");
      delete afterProps[f.id];
      continue;
    }
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "node", id: targetCol.id }, ctx.pool);

    const affectedIds = [...new Set([...added, ...removed])];
    const targetRecRes = await c.query<NodeRow>(
      `select * from nodes
        where workspace_id = $1 and parent_id = $2 and type = 'record' and deleted_at is null
          and id = any($3::text[]) order by id for update`,
      [workspaceId, f.relationTarget, affectedIds],
    );
    const found = new Set(targetRecRes.rows.map((record) => record.id));
    if (added.some((id) => !found.has(id))) {
      if (!restoring) throw new AppError("bad_request", "新增关联记录不存在或不属于目标集合");
      setRelationIds(afterProps, f.id, [...afterSet].filter((id) => found.has(id)));
    }
    const addedSet = new Set(added);
    const removedSet = new Set(removed);

    for (const tr of targetRecRes.rows) {
      if (tr.id === sourceRecordId) continue;
      await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "node", id: tr.id }, ctx.pool);
      const curIds = extractRelationIds(tr.props[inverseField.id]);
      const nextList = [...curIds];
      let changed = false;
      if (addedSet.has(tr.id) && !nextList.includes(sourceRecordId)) {
        nextList.push(sourceRecordId);
        changed = true;
      }
      if (removedSet.has(tr.id)) {
        const idx = nextList.indexOf(sourceRecordId);
        if (idx >= 0) {
          nextList.splice(idx, 1);
          changed = true;
        }
      }
      if (!changed) continue;

      const nextProps: Record<string, unknown> = { ...tr.props };
      setRelationIds(nextProps, inverseField.id, nextList);

      await c.query(
        "update nodes set props = $2::jsonb, updated_by = $3, updated_at = now() where id = $1",
        [tr.id, JSON.stringify(nextProps), actorId],
      );
      await syncRecordRelationEdges(c, workspaceId, tr.id, targetFields, nextProps, actorId);
    }
  }
}

export async function clearDeletedRecordRelations(c: import("pg").PoolClient, ctx: OpContext, deletedIds: string[]) {
  const records = await c.query<NodeRow & { collection_props: Record<string, unknown> }>(
    `select n.*, collection.props as collection_props from nodes n
       join nodes collection on collection.id = n.parent_id
      where n.workspace_id = $1 and n.type = 'record' and n.deleted_at is null
        and exists (select 1 from edges e join nodes deleted on deleted.id = e.dst_node
                     where e.src_node = n.id and e.kind = 'rel_field' and deleted.type = 'record'
                       and e.dst_node = any($2::text[]))
      order by n.id for update of n`, [ctx.principal.workspace_id, deletedIds],
  );
  const deleted = new Set(deletedIds);
  for (const record of records.rows) {
    const fields = SchemaSchema.safeParse(record.collection_props.schema).data?.fields ?? [];
    const props = { ...record.props };
    let changed = false;
    for (const field of fields) {
      if (field.type !== "relation" || !field.bidirectional) continue;
      const previous = extractRelationIds(props[field.id]);
      const next = previous.filter((id) => !deleted.has(id));
      if (next.length === previous.length) continue;
      changed = true;
      setRelationIds(props, field.id, next);
    }
    if (!changed) continue;
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "node", id: record.parent_id! }, ctx.pool);
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "node", id: record.id }, ctx.pool);
    await c.query("update nodes set props = $2::jsonb, updated_by = $3, updated_at = now() where id = $1",
      [record.id, JSON.stringify(props), ctx.principal.id]);
    await syncRecordRelationEdges(c, ctx.principal.workspace_id, record.id, fields, props, ctx.principal.id);
  }
}

export async function restoreRecordRelations(c: import("pg").PoolClient, ctx: OpContext, restoredIds: string[]) {
  const records = await c.query<NodeRow & { collection_props: Record<string, unknown> }>(
    `select n.*, collection.props as collection_props from nodes n
       join nodes collection on collection.id = n.parent_id and collection.deleted_at is null
      where n.workspace_id = $1 and n.id = any($2::text[]) and n.type = 'record' and n.deleted_at is null
      order by n.id for update of n`, [ctx.principal.workspace_id, restoredIds],
  );
  for (const record of records.rows) {
    const fields = SchemaSchema.safeParse(record.collection_props.schema).data?.fields ?? [];
    const props = { ...record.props };
    await syncBidirectionalRelations(c, ctx, record.id, record.parent_id!, fields, {}, props, true);
    if (JSON.stringify(props) !== JSON.stringify(record.props)) {
      await c.query("update nodes set props = $2::jsonb where id = $1", [record.id, JSON.stringify(props)]);
    }
    await syncRecordRelationEdges(c, ctx.principal.workspace_id, record.id, fields, props, ctx.principal.id);
  }
}

/* ---------------------------- record.create ---------------------------- */

export async function nextRecordSortKey(c: import("pg").PoolClient, collectionId: string): Promise<string> {
  const res = await c.query<{ sort_key: string }>(
    "select sort_key from nodes where parent_id = $1 order by sort_key collate \"C\" desc limit 1",
    [collectionId],
  );
  return keyBetween(res.rows[0]?.sort_key ?? null, null);
}

/**
 * 记录标题优先使用主文本字段，空值时回退到其他非空文本或 URL。
 * 表格首列永远有东西，用户不必额外维护一个 title 字段。
 */
function deriveTitle(fields: Field[], props: Record<string, unknown>, fallback: string,
  primary = resolveRecordPrimaryTextField(fields)): string {
  const primaryValue = primary && props[primary.id];
  if (typeof primaryValue === "string" && primaryValue.trim()) return primaryValue.slice(0, 200);
  for (const f of fields) {
    if ((f.type !== "text" && f.type !== "url") || journalPageProps.includes(f.id)) continue;
    const v = props[f.id];
    if (typeof v === "string" && v.trim() !== "") return v.slice(0, 200);
  }
  return fallback;
}

export async function insertCollectionRecord(
  c: import("pg").PoolClient,
  ctx: OpContext,
  collection: Pick<NodeRow, "id" | "space_id" | "workspace_id" | "props">,
  fields: Field[],
  title: string,
  props: Record<string, unknown>,
  bodyMd: string,
  templateId: string | null,
  auditOp: "record.create" | "journal.getOrCreate",
): Promise<NodeRow> {
  await lockJournalCollections(c, collection.workspace_id, [collection.id]);
  if (auditOp === "record.create") {
    for (const fieldId of journalDateFieldIds(collection, fields)) {
      await assertUniqueJournalDate(c, collection, fieldId, props[fieldId]);
    }
  }
  const sortKey = await nextRecordSortKey(c, collection.id);
  const parsedTree = bodyMd.trim() || auditOp === "journal.getOrCreate"
    ? normalizeTree(markdownToInput(bodyMd), ctx.principal.id)
    : null;
  const docJson = parsedTree ? JSON.stringify(parsedTree) : null;
  const plainText = auditOp === "journal.getOrCreate"
    ? buildNodePlainText(parsedTree, props) : parsedTree ? treeText(parsedTree) : null;
  const withPlainText = await hasNodesPlainTextColumn(c, ctx.pool);

  const res = withPlainText
    ? await c.query<NodeRow>(
        `insert into nodes
          (id, workspace_id, space_id, parent_id, type, title, props, doc, plain_text, sort_key, created_by, updated_by)
         values ($1,$2,$3,$4,'record',$5,$6::jsonb,$7::jsonb,$8,$9,$10,$10)
         returning ${RETURNING_NODE}`,
        [
          ulid(),
          ctx.principal.workspace_id,
          collection.space_id,
          collection.id,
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
         returning ${RETURNING_NODE}`,
        [
          ulid(),
          ctx.principal.workspace_id,
          collection.space_id,
          collection.id,
          title,
          JSON.stringify(props),
          docJson,
          sortKey,
          ctx.principal.id,
        ],
      );
  const created = res.rows[0]!;
  await assertNodeTags(c, ctx, [created.id]);
  await syncRecordRelationEdges(c, ctx.principal.workspace_id, created.id, fields, props, ctx.principal.id);
  await syncBidirectionalRelations(
    c,
    ctx,
    created.id,
    collection.id,
    fields,
    {},
    props,
  );
  if (parsedTree) {
    await syncNodeLinks(c, ctx.principal.workspace_id, created.id, parsedTree, ctx.principal.id);
  }

  await recordChange(c, ctx, {
    op: auditOp,
    riskClass: 1,
    nodeId: created.id,
    payload: {
      recordId: created.id,
      collectionId: collection.id,
      ...(auditOp === "journal.getOrCreate" ? { date: title } : { values: props }),
      templateId,
    },
    inverse: { kind: "record.delete", recordId: created.id },
  });

  return created;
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
    tags: TagsSchema.nullable().optional(),
    props: z.object({ tags: TagsSchema.nullable().optional() }).optional(),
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
    const { row: collection, fields, templates } = await loadCollection(c, input.collectionId, true);
    let mergedValues: Record<string, unknown> = { ...input.values };
    let bodyMd = input.bodyMarkdown ?? "";
    if (input.templateId) {
      const tpl = templates.find((t) => t.id === input.templateId);
      if (!tpl) throw new AppError("not_found", "记录模板不存在");
      const validIds = new Set(fields.filter((f) => !isReadOnlyFieldType(f.type)).map((f) => f.id));
      const baseFromTpl: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(tpl.values)) {
        if (validIds.has(k)) baseFromTpl[k] = v;
      }
      mergedValues = { ...baseFromTpl, ...input.values };
      if (input.bodyMarkdown === undefined && tpl.bodyMarkdown) {
        bodyMd = tpl.bodyMarkdown;
      }
    }
    const values = normalizeRecordProps(fields, mergedValues);
    const tagInput = input.tags === undefined ? input.props?.tags : input.tags;
    const { props } = resolveTagProps(values, tagInput);
    const title = deriveTitle(fields, props, "未命名记录");
    const created = await insertCollectionRecord(c, ctx, collection, fields, title, props, bodyMd,
      input.templateId ?? null, "record.create");

    const seqById = new Map<string, number>();
    if (fields.some((f) => f.type === "uniqueId")) {
      seqById.set(
        created.id,
        await computeSingleRecordSeqNum(c, input.collectionId, created.id),
      );
    }

    const enriched = await enrichRecordsWithDerived(
      c,
      ctx,
      fields,
      [toRecordView(created)],
      { seqById },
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
    expectedRevision: RevisionSchema.optional(),
    values: z.record(z.string(), z.unknown()).default({}),
    tags: TagsSchema.nullable().optional(),
    props: z.object({ tags: TagsSchema.nullable().optional() }).optional(),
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
    await lockRecordAndCollection(c, ctx.principal.workspace_id, input.recordId);
    const res = await c.query<NodeRow>("select * from nodes where id = $1 and deleted_at is null", [input.recordId]);
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "记录不存在");
    assertExpectedRevision(row, input.expectedRevision);
    if (row.type !== "record" || !row.parent_id) throw new AppError("bad_request", "目标不是集合下的记录");

    const { row: collection, fields } = await loadCollection(c, row.parent_id);
    await lockJournalCollections(c, collection.workspace_id, [collection.id]);

    // 合并而不是覆盖：只传改动的字段，其余保留
    const before = { ...row.props };
    const tagInput = input.tags === undefined ? input.props?.tags : input.tags;
    const merged = { ...before };
    const patch = normalizeRecordProps(fields, input.values);
    for (const [key] of Object.entries(input.values)) {
      if (patch[key] === undefined) delete merged[key];
    }
    Object.assign(merged, patch);
    const nextProps = tagInput === undefined && !Object.hasOwn(input.values, "tags")
      ? merged : resolveTagProps(merged, tagInput).props;

    const changedFields = fields.filter(({ id }) => Object.hasOwn(input.values, id) && JSON.stringify(before[id]) !== JSON.stringify(nextProps[id]));
    const primary = resolveRecordPrimaryTextField(fields);
    const titleChanged = primary ? changedFields.includes(primary) : changedFields.some(({ type }) => type === "text" || type === "url");
    const title = titleChanged ? deriveTitle(fields, nextProps, row.title, primary) : row.title;
    for (const fieldId of journalDateFieldIds(collection, fields)) {
      if (changedFields.some(({ id }) => id === fieldId)) {
        await assertUniqueJournalDate(c, collection, fieldId, nextProps[fieldId], row.id);
      }
    }
    const updated = await c.query<NodeRow>(
      `update nodes set props = $2::jsonb, title = $3, updated_by = $4, updated_at = now()
        where id = $1 returning *`,
      [input.recordId, JSON.stringify(nextProps), title, ctx.principal.id],
    );
    await assertNodeTags(c, ctx, [input.recordId]);
    await syncRecordRelationEdges(c, ctx.principal.workspace_id, input.recordId, fields, nextProps, ctx.principal.id);
    await syncBidirectionalRelations(
      c,
      ctx,
      input.recordId,
      row.parent_id,
      fields,
      before,
      nextProps,
    );

    await recordChange(c, ctx, {
      op: "record.update",
      riskClass: 1,
      nodeId: input.recordId,
      payload: { recordId: input.recordId, before, after: nextProps },
      inverse: { kind: "record.update", recordId: input.recordId, values: before },
    });

    const updatedRow = updated.rows[0]!;
    const seqById = new Map<string, number>();
    if (fields.some((f) => f.type === "uniqueId")) {
      seqById.set(
        updatedRow.id,
        await computeSingleRecordSeqNum(c, row.parent_id, updatedRow.id),
      );
    }

    const enriched = await enrichRecordsWithDerived(
      c,
      ctx,
      fields,
      [toRecordView(updatedRow)],
      { seqById },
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
      // 派生 / 系统字段值由服务端即时计算，不存入记录，转换时清空
      case "formula":
      case "rollup":
      case "createdTime":
      case "createdBy":
      case "lastEditedTime":
      case "lastEditedBy":
      case "uniqueId":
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

function normalizeFieldInput(f: FieldInput): Field {
  let relationTarget = f.relationTarget;
  let bidirectional = f.bidirectional;
  let syncedPropertyId = f.syncedPropertyId;
  let inverseFieldName = f.inverseFieldName;
  let options: OptionItem[] | undefined;

  if (Array.isArray(f.options)) {
    options = f.options;
  } else if (f.options && typeof f.options === "object") {
    const relOpts = f.options;
    if (!relationTarget && relOpts.targetCollectionId) relationTarget = relOpts.targetCollectionId;
    if (bidirectional === undefined && relOpts.bidirectional !== undefined) bidirectional = relOpts.bidirectional;
    if (!syncedPropertyId && relOpts.syncedPropertyId) syncedPropertyId = relOpts.syncedPropertyId;
    if (!inverseFieldName && relOpts.inverseFieldName) inverseFieldName = relOpts.inverseFieldName;
  }

  if (f.type === "status" && (!options || options.length === 0)) {
    options = DEFAULT_STATUS_OPTIONS.map((o) => (typeof o === "string" ? o : { ...o }));
  }

  const out: Field = {
    id: f.id,
    name: f.name,
    type: f.type,
    ...(options !== undefined ? { options } : {}),
    ...(f.formula !== undefined ? { formula: f.formula } : {}),
    ...(relationTarget !== undefined ? { relationTarget } : {}),
    ...(bidirectional ? { bidirectional: true } : {}),
    ...(syncedPropertyId !== undefined ? { syncedPropertyId } : {}),
    ...(inverseFieldName !== undefined ? { inverseFieldName } : {}),
    ...(f.uniqueIdPrefix !== undefined ? { uniqueIdPrefix: f.uniqueIdPrefix } : {}),
    ...(f.rollupRelation !== undefined ? { rollupRelation: f.rollupRelation } : {}),
    ...(f.rollupTargetField !== undefined ? { rollupTargetField: f.rollupTargetField } : {}),
    ...(f.rollupFn !== undefined ? { rollupFn: f.rollupFn } : {}),
    ...(f.hidden !== undefined ? { hidden: f.hidden } : {}),
    ...(f.primary !== undefined ? { primary: f.primary } : {}),
    ...(f.sensitive !== undefined ? { sensitive: f.sensitive } : {}),
  };
  return out;
}

function makeUniqueFieldId(stemRaw: string, taken: ReadonlySet<string>): string {
  const clean = stemRaw.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24);
  const stem = /^[a-z]/.test(clean) ? clean : `rel_${clean || "back"}`;
  let id = stem;
  for (let i = 2; taken.has(id); i++) {
    id = `${stem.slice(0, 26)}_${i}`;
  }
  return id;
}

function makeUniqueFieldName(base: string, existingNames: ReadonlySet<string>): string {
  const clean = base.trim() || "关联记录";
  if (!existingNames.has(clean)) return clean;
  for (let i = 2; ; i++) {
    const candidate = `${clean} ${i}`;
    if (!existingNames.has(candidate)) return candidate;
  }
}

export const collectionUpdateSchema = defineOp({
  name: "collection.updateSchema",
  title: "修改集合字段定义",
  description:
    "整体替换一个集合的字段定义（增删改字段、改名、改类型、显示或隐藏，支持双向关联自动在目标集合创建反向关联列）。" +
    "删除字段会同时清掉所有记录里这个字段的值；改类型或改选项时，能自动转换的值留下，不能转换的清空。" +
    "低风险可逆操作，会记录审计。",
  input: z.object({
    collectionId: z.string(),
    fields: z.array(FieldInputSchema).min(1).max(100),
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

    const normalizedFields: Field[] = input.fields.map(normalizeFieldInput);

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

    // 双向关联：自动在目标集合创建或绑定反向 relation 列，并把 syncedPropertyId 写回双方 schema
    for (let i = 0; i < normalizedFields.length; i++) {
      const f = normalizedFields[i]!;
      if (f.type !== "relation" || !f.bidirectional) continue;
      if (!f.relationTarget) throw new AppError("bad_request", "双向关联必须指定目标集合");

      if (f.relationTarget === input.collectionId) {
        // 自关联：未指定反向列时默认对称指向自身
        if (!f.syncedPropertyId) {
          normalizedFields[i] = { ...f, syncedPropertyId: f.id };
        }
        continue;
      }

      const targetRes = await c.query<NodeRow>(
        "select * from nodes where id = $1 and workspace_id = $2 and type = 'collection' and deleted_at is null for update",
        [f.relationTarget, ctx.principal.workspace_id],
      );
      const targetCol = targetRes.rows[0];
      if (!targetCol) throw new AppError("bad_request", "双向关联的目标集合不存在");
      await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "node", id: targetCol.id }, ctx.pool);

      const targetFields = [...(SchemaSchema.safeParse(targetCol.props["schema"]).data?.fields ?? [])];
      const existingIdx = f.syncedPropertyId
        ? targetFields.findIndex((tf) => tf.id === f.syncedPropertyId && tf.type === "relation")
        : -1;

      let inverseId: string;
      let targetDirty = false;
      if (existingIdx >= 0) {
        const existing = targetFields[existingIdx]!;
        if (existing.relationTarget !== input.collectionId ||
            (existing.bidirectional && existing.syncedPropertyId && existing.syncedPropertyId !== f.id)) {
          throw new AppError("conflict", "该反向关联字段已指向其他集合或字段");
        }
        inverseId = existing.id;
        if (
          !existing.bidirectional ||
          existing.syncedPropertyId !== f.id
        ) {
          targetFields[existingIdx] = {
            ...existing,
            relationTarget: input.collectionId,
            bidirectional: true,
            syncedPropertyId: f.id,
          };
          targetDirty = true;
        }
      } else {
        const takenIds = new Set(targetFields.map((tf) => tf.id));
        const takenNames = new Set(targetFields.map((tf) => tf.name));
        inverseId = makeUniqueFieldId(`rel_${row.id.slice(-6)}`, takenIds);
        const inverseName = makeUniqueFieldName(
          f.inverseFieldName?.trim() || row.title || "关联记录",
          takenNames,
        );
        targetFields.push({
          id: inverseId,
          name: inverseName,
          type: "relation",
          relationTarget: input.collectionId,
          bidirectional: true,
          syncedPropertyId: f.id,
        });
        targetDirty = true;
      }

      normalizedFields[i] = { ...f, syncedPropertyId: inverseId };

      if (targetDirty) {
        const nextTargetProps = { ...targetCol.props, schema: { fields: targetFields } };
        await c.query(
          "update nodes set props = $2::jsonb, updated_by = $3, updated_at = now() where id = $1",
          [targetCol.id, JSON.stringify(nextTargetProps), ctx.principal.id],
        );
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
      await assertNodeTags(c, ctx, res.rows.map((record) => record.id));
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

/* ---------------------------- 持久化多视图（Saved Views） ---------------------------- */

export const collectionSaveViews = defineOp({
  name: "collection.saveViews",
  title: "保存集合多视图配置",
  description:
    "持久化保存集合的多视图标签页配置（表格、看板、日历、列表、画廊、时间线），" +
    "每个视图独立存储筛选条件、排序、分组、可见列、封面字段与日期字段。低风险可逆操作，会记录审计。",
  input: z.object({
    collectionId: z.string(),
    savedViews: z.array(SavedViewSpecSchema).min(1).max(50),
  }),
  output: z.object({
    savedViews: z.array(SavedViewSpecSchema),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadCollectionRow(c, input.collectionId);
    const seen = new Set<string>();
    for (const v of input.savedViews) {
      if (seen.has(v.id)) {
        throw new AppError("bad_request", `视图 id「${v.id}」重复`);
      }
      seen.add(v.id);
    }

    const prevParsed = z.array(SavedViewSpecSchema).safeParse(row.props["savedViews"]);
    const before = prevParsed.success ? prevParsed.data : [];

    const nextProps = { ...row.props, savedViews: input.savedViews };
    await c.query(
      "update nodes set props = $2::jsonb, updated_by = $3, updated_at = now() where id = $1",
      [input.collectionId, JSON.stringify(nextProps), ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "collection.saveViews",
      riskClass: 1,
      nodeId: input.collectionId,
      payload: { collectionId: input.collectionId, savedViews: input.savedViews },
      inverse: { kind: "collection.restoreViews", collectionId: input.collectionId, savedViews: before },
    });

    return { savedViews: input.savedViews };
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
