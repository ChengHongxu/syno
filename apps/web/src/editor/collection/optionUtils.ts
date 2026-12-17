/**
 * 集合属性、选项颜色、状态分组、日期值解析、主标题列识别与列尾统计的纯函数工具库。
 */
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import type { ParsedRoute } from "../../router/router.ts";

export const NEW_RECORD_LABEL = "+ 新建";

export const ALL_FIELD_TYPES = [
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

export type FieldType = (typeof ALL_FIELD_TYPES)[number];

export const SYSTEM_FIELD_TYPES = new Set<FieldType>([
  "createdTime",
  "createdBy",
  "lastEditedTime",
  "lastEditedBy",
  "uniqueId",
]);

export const READONLY_FIELD_TYPES = new Set<FieldType>([
  "formula",
  "rollup",
  "createdTime",
  "createdBy",
  "lastEditedTime",
  "lastEditedBy",
  "uniqueId",
]);

export function isSystemField(type: string): boolean {
  return SYSTEM_FIELD_TYPES.has(type as FieldType);
}

export function isReadOnlyField(type: string): boolean {
  return READONLY_FIELD_TYPES.has(type as FieldType);
}

export const FIELD_TYPE_LABEL: Record<FieldType, string> = {
  text: "文本",
  number: "数字",
  select: "单选",
  multiSelect: "多选",
  status: "状态",
  date: "日期",
  checkbox: "复选框",
  person: "人员",
  url: "链接",
  file: "文件",
  relation: "关系",
  rollup: "Rollup",
  formula: "公式",
  createdTime: "创建时间",
  createdBy: "创建人",
  lastEditedTime: "最后编辑时间",
  lastEditedBy: "最后编辑人",
  uniqueId: "唯一编号",
};

/** 鲜明顺序的 Notion 10 色板：蓝/紫/绿/橙放最前，避免前几项永远灰/棕 */
export const VIVID_TAG_COLORS = [
  "blue",
  "purple",
  "green",
  "orange",
  "pink",
  "red",
  "yellow",
  "teal",
  "brown",
  "gray",
] as const;

export type VividTagColor = (typeof VIVID_TAG_COLORS)[number];
export type TagColor = VividTagColor | "default";

const VALID_COLORS = new Set<string>([...VIVID_TAG_COLORS, "default"]);

export const TAG_COLOR_LABELS: Record<VividTagColor, string> = {
  blue: "蓝色",
  purple: "紫色",
  green: "绿色",
  orange: "橙色",
  pink: "粉色",
  red: "红色",
  yellow: "黄色",
  teal: "青色",
  brown: "棕色",
  gray: "灰色",
};

export const STATUS_GROUPS = ["todo", "in_progress", "complete"] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number];

export const STATUS_GROUP_META: Record<StatusGroup, { label: string; defaultColor: VividTagColor }> = {
  todo: { label: "待办", defaultColor: "gray" },
  in_progress: { label: "进行中", defaultColor: "blue" },
  complete: { label: "已完成", defaultColor: "green" },
};

export type OptionItem =
  | string
  | {
      label: string;
      color?: string;
      group?: StatusGroup;
    };

export interface NormalizedOption {
  label: string;
  color: VividTagColor;
  group?: StatusGroup;
}

export const DEFAULT_STATUS_OPTIONS: NormalizedOption[] = [
  { label: "未开始", color: "gray", group: "todo" },
  { label: "进行中", color: "blue", group: "in_progress" },
  { label: "已完成", color: "green", group: "complete" },
];

export const DEFAULT_SELECT_OPTIONS: NormalizedOption[] = [
  { label: "选项 1", color: "blue" },
  { label: "选项 2", color: "purple" },
  { label: "选项 3", color: "green" },
];

export function isValidColor(c: unknown): c is VividTagColor {
  return typeof c === "string" && c !== "default" && VALID_COLORS.has(c);
}

export function getOptionLabel(opt: OptionItem): string {
  return typeof opt === "string" ? opt : opt.label;
}

export function getOptionLabels(options?: readonly OptionItem[]): string[] {
  if (!options) return [];
  return options.map(getOptionLabel);
}

export function inferStatusGroup(label: string, index: number, total: number): StatusGroup {
  const s = label.trim().toLowerCase();
  if (/已完成|完成|done|complete|closed|归档|已发布|已解决/.test(s)) return "complete";
  if (/进行中|处理中|评审|测试|doing|progress|review|active/.test(s)) return "in_progress";
  if (/未开始|待办|待处理|todo|backlog|新建|计划/.test(s)) return "todo";
  if (total >= 3 && index === total - 1) return "complete";
  if (index === 0) return "todo";
  return "in_progress";
}

function stableHash(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function normalizeOptions(
  options?: readonly OptionItem[],
  isStatus = false,
): NormalizedOption[] {
  const raw = options && options.length > 0 ? options : isStatus ? DEFAULT_STATUS_OPTIONS : [];
  return raw.map((opt, idx) => {
    const label = getOptionLabel(opt);
    const explicitColor = typeof opt === "object" && isValidColor(opt.color) ? opt.color : undefined;
    const explicitGroup =
      typeof opt === "object" &&
      opt.group &&
      (STATUS_GROUPS as readonly string[]).includes(opt.group)
        ? opt.group
        : undefined;
    const group = isStatus ? (explicitGroup ?? inferStatusGroup(label, idx, raw.length)) : explicitGroup;
    const color: VividTagColor =
      explicitColor ??
      (isStatus && group
        ? STATUS_GROUP_META[group].defaultColor
        : VIVID_TAG_COLORS[idx % VIVID_TAG_COLORS.length]!);
    return group ? { label, color, group } : { label, color };
  });
}

export function getOptionColor(
  options: readonly OptionItem[] | undefined,
  label: string,
  isStatus = false,
): VividTagColor {
  const normalized = normalizeOptions(options, isStatus);
  const found = normalized.find((o) => o.label === label);
  if (found) return found.color;
  if (isStatus) {
    return STATUS_GROUP_META[inferStatusGroup(label, 0, 1)].defaultColor;
  }
  return VIVID_TAG_COLORS[stableHash(label) % VIVID_TAG_COLORS.length]!;
}

export function getOptionGroup(
  options: readonly OptionItem[] | undefined,
  label: string,
): StatusGroup {
  const normalized = normalizeOptions(options, true);
  const found = normalized.find((o) => o.label === label);
  if (found?.group) return found.group;
  return inferStatusGroup(label, 0, 1);
}

export function setOptionColor(
  options: readonly OptionItem[] | undefined,
  label: string,
  color: VividTagColor,
  isStatus = false,
): NormalizedOption[] {
  const normalized = normalizeOptions(options, isStatus);
  return normalized.map((o) => (o.label === label ? { ...o, color } : o));
}

export function appendOption(
  options: readonly OptionItem[] | undefined,
  rawLabel: string,
  opts?: { color?: VividTagColor; group?: StatusGroup; isStatus?: boolean },
): NormalizedOption[] {
  const label = rawLabel.trim();
  const isStatus = Boolean(opts?.isStatus || opts?.group);
  const normalized = normalizeOptions(options, isStatus);
  if (!label || normalized.some((o) => o.label === label)) return normalized;
  const usedColors = new Set(normalized.map((o) => o.color));
  const nextVivid =
    VIVID_TAG_COLORS.find((c) => !usedColors.has(c)) ??
    VIVID_TAG_COLORS[normalized.length % VIVID_TAG_COLORS.length]!;
  const group = isStatus ? (opts?.group ?? "in_progress") : undefined;
  const color =
    opts?.color ?? (group ? STATUS_GROUP_META[group].defaultColor : nextVivid);
  return [...normalized, group ? { label, color, group } : { label, color }];
}

/* ------------------------------ 主标题列识别 ------------------------------ */

export function getPrimaryFieldId(
  fields: readonly { id: string; type: string; primary?: boolean }[],
): string | null {
  const explicit = fields.find((f) => f.primary);
  if (explicit) return explicit.id;
  const byTitle = fields.find((f) => f.id === "title");
  if (byTitle) return byTitle.id;
  const firstText = fields.find((f) => f.type === "text");
  if (firstText) return firstText.id;
  return fields[0]?.id ?? null;
}

type RecordTitleSource = { title: string; props?: Record<string, unknown> };

export function recordTitleValue({ title, props }: RecordTitleSource, fieldId?: string): string {
  const value = fieldId ? props?.[fieldId] : undefined;
  if (typeof value === "string" && value.trim()) return value;
  if (!title.trim()) return "";
  // 旧记录创建时会在节点标题里保存兜底值，字段里显式输入的同名标题仍应保留。
  if ((title === "未命名记录" || title === UNTITLED_PAGE_LABEL) &&
      !Object.values(props ?? {}).includes(title)) return "";
  return title;
}

export function recordDisplayTitle(record: RecordTitleSource): string {
  return recordTitleValue(record) || UNTITLED_PAGE_LABEL;
}

/* ------------------------------ 日期时间 + 区间解析 ------------------------------ */

export interface DateFieldValue {
  start: string;
  end?: string | null;
  includeTime?: boolean;
}

export interface ParsedDateField {
  startDate: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  endDate: string; // YYYY-MM-DD or ""
  endTime: string; // HH:mm
  hasEnd: boolean;
  includeTime: boolean;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/;

function splitDateAndTime(raw: string): { date: string; time: string; hadTime: boolean } | null {
  const s = raw.trim();
  if (!s) return null;
  const only = DATE_ONLY_RE.exec(s);
  if (only) return { date: s, time: "09:00", hadTime: false };

  const local = LOCAL_DATETIME_RE.exec(s);
  if (local) {
    const date = `${local[1]}-${local[2]}-${local[3]}`;
    const time = `${local[4]}:${local[5]}`;
    // 纯 UTC 午夜（如 YYYY-MM-DDT00:00:00.000Z）默认视作不含时间，避免旧纯日期数据多出 00:00
    const isUtcMidnight = s.endsWith("T00:00:00.000Z");
    return { date, time: isUtcMidnight ? "09:00" : time, hadTime: !isUtcMidnight };
  }

  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  const time = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  return { date, time, hadTime: true };
}

export function isDateObject(raw: unknown): raw is DateFieldValue {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    typeof (raw as Record<string, unknown>).start === "string"
  );
}

export function parseDateFieldValue(raw: unknown): ParsedDateField | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "string") {
    const s = splitDateAndTime(raw);
    if (!s) return null;
    return {
      startDate: s.date,
      startTime: s.time,
      endDate: "",
      endTime: "18:00",
      hasEnd: false,
      includeTime: s.hadTime,
    };
  }
  if (isDateObject(raw)) {
    const s = splitDateAndTime(raw.start);
    if (!s) return null;
    const e = typeof raw.end === "string" && raw.end.trim() ? splitDateAndTime(raw.end) : null;
    const includeTime = raw.includeTime !== undefined ? Boolean(raw.includeTime) : s.hadTime || Boolean(e?.hadTime);
    return {
      startDate: s.date,
      startTime: s.time,
      endDate: e?.date ?? "",
      endTime: e?.time ?? "18:00",
      hasEnd: Boolean(e),
      includeTime,
    };
  }
  return null;
}

/** 提取起始日期 YYYY-MM-DD（供日历视图、筛选器兼容对象与字符串值） */
export function extractDateStart(raw: unknown): string | null {
  const parsed = parseDateFieldValue(raw);
  return parsed ? parsed.startDate : null;
}

function slashDate(ymd: string): string {
  return ymd.replace(/-/g, "/");
}

/** 单元格与卡片友好日期展示：2026/11/20、2026/11/20 14:30、2026/11/20 14:30 → 2026/11/22 18:00 */
export function formatDateValue(raw: unknown): string {
  const p = parseDateFieldValue(raw);
  if (!p) return "";
  const startStr = p.includeTime ? `${slashDate(p.startDate)} ${p.startTime}` : slashDate(p.startDate);
  if (p.hasEnd && p.endDate) {
    const endStr = p.includeTime ? `${slashDate(p.endDate)} ${p.endTime}` : slashDate(p.endDate);
    return `${startStr} → ${endStr}`;
  }
  return startStr;
}

export function serializeDateFieldValue(input: {
  startDate: string;
  startTime?: string;
  endDate?: string;
  endTime?: string;
  hasEnd?: boolean;
  includeTime?: boolean;
}): string | DateFieldValue | null {
  const startDate = input.startDate.trim();
  if (!startDate) return null;
  const includeTime = Boolean(input.includeTime);
  const startTime = (input.startTime || "09:00").slice(0, 5);
  const start = includeTime ? `${startDate}T${startTime}` : startDate;

  if (!input.hasEnd && !includeTime) {
    return startDate;
  }

  const endDate = input.hasEnd ? (input.endDate || startDate).trim() : "";
  const endTime = (input.endTime || "18:00").slice(0, 5);
  const end = endDate ? (includeTime ? `${endDate}T${endTime}` : endDate) : null;

  return {
    start,
    ...(end ? { end } : {}),
    includeTime,
  };
}

/* ------------------------------ 列尾统计（Calculate） ------------------------------ */

export type CalcType =
  | "none"
  | "count"
  | "not_empty"
  | "empty"
  | "percent_not_empty"
  | "sum"
  | "avg"
  | "min"
  | "max";

export const CALC_LABELS: Record<CalcType, string> = {
  none: "无",
  count: "计数",
  not_empty: "非空",
  empty: "空值",
  percent_not_empty: "非空百分比",
  sum: "求和",
  avg: "平均",
  min: "最小",
  max: "最大",
};

export const COMMON_CALCS: CalcType[] = ["none", "count", "not_empty", "empty", "percent_not_empty"];
export const NUMERIC_CALCS: CalcType[] = ["sum", "avg", "min", "max"];

export function isValueEmpty(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "boolean") return !v;
  if (isDateObject(v)) return !v.start?.trim();
  return false;
}

export function isNumericColumn(
  field: { type: string; rollupFn?: string },
  rows: readonly { props: Record<string, unknown> }[],
  fieldId: string,
): boolean {
  if (field.type === "number") return true;
  if (field.type === "rollup") {
    if (field.rollupFn && ["count", "sum", "avg", "min", "max", "checked"].includes(field.rollupFn)) {
      return true;
    }
  }
  if (field.type === "formula" || field.type === "rollup") {
    return rows.some((r) => typeof r.props[fieldId] === "number" && Number.isFinite(r.props[fieldId] as number));
  }
  return false;
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const rounded = Math.round(n * 100) / 100;
  return rounded.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

export function computeCalculation(
  calc: CalcType | undefined,
  fieldId: string,
  rows: readonly { props: Record<string, unknown> }[],
): string | null {
  if (!calc || calc === "none") return null;
  const total = rows.length;
  if (calc === "count") return `计数 ${total}`;

  const vals = rows.map((r) => r.props[fieldId]);
  const nonEmpty = vals.filter((v) => !isValueEmpty(v)).length;

  if (calc === "not_empty") return `非空 ${nonEmpty}`;
  if (calc === "empty") return `空值 ${total - nonEmpty}`;
  if (calc === "percent_not_empty") {
    const pct = total === 0 ? 0 : Math.round((nonEmpty / total) * 100);
    return `非空 ${pct}%`;
  }

  const nums = vals
    .map((v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN))
    .filter((n) => Number.isFinite(n));

  if (nums.length === 0) return `${CALC_LABELS[calc]} —`;

  if (calc === "sum") {
    const sum = nums.reduce((a, b) => a + b, 0);
    return `求和 ${fmtNum(sum)}`;
  }
  if (calc === "avg") {
    const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
    return `平均 ${fmtNum(avg)}`;
  }
  if (calc === "min") {
    return `最小 ${fmtNum(Math.min(...nums))}`;
  }
  if (calc === "max") {
    return `最大 ${fmtNum(Math.max(...nums))}`;
  }
  return null;
}

/* ------------------------------ 集合视图持久化配置 ------------------------------ */

export interface CollectionViewsProps {
  groupBy?: string | null;
  kanbanGroupBy?: string | null;
  calculations?: Record<string, CalcType>;
  columnWidths?: Record<string, number>;
  filter?: Array<{ id: string; field: string; op: string; value: string }>;
  sort?: Array<{ field: string; dir: "asc" | "desc" }>;
  visibleFields?: string[];
}

export function readCollectionViewsProps(nodeProps?: Record<string, unknown>): CollectionViewsProps {
  const raw = nodeProps?.views;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: CollectionViewsProps = {};
  if (typeof obj.groupBy === "string" || obj.groupBy === null) {
    out.groupBy = obj.groupBy;
  }
  if (typeof obj.kanbanGroupBy === "string" || obj.kanbanGroupBy === null) {
    out.kanbanGroupBy = obj.kanbanGroupBy;
  }
  if (obj.calculations && typeof obj.calculations === "object" && !Array.isArray(obj.calculations)) {
    const calcs: Record<string, CalcType> = {};
    for (const [k, v] of Object.entries(obj.calculations as Record<string, unknown>)) {
      if (typeof v === "string" && v in CALC_LABELS) {
        calcs[k] = v as CalcType;
      }
    }
    out.calculations = calcs;
  }
  if (obj.columnWidths && typeof obj.columnWidths === "object" && !Array.isArray(obj.columnWidths)) {
    const widths: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj.columnWidths as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) widths[k] = v;
    }
    out.columnWidths = widths;
  }
  if (Array.isArray(obj.filter)) {
    out.filter = obj.filter.filter(
      (r): r is { id: string; field: string; op: string; value: string } =>
        Boolean(r) &&
        typeof r === "object" &&
        typeof (r as Record<string, unknown>).id === "string" &&
        typeof (r as Record<string, unknown>).field === "string" &&
        typeof (r as Record<string, unknown>).op === "string" &&
        typeof (r as Record<string, unknown>).value === "string",
    );
  }
  if (Array.isArray(obj.sort)) {
    out.sort = obj.sort.filter(
      (s): s is { field: string; dir: "asc" | "desc" } =>
        Boolean(s) &&
        typeof s === "object" &&
        typeof (s as Record<string, unknown>).field === "string" &&
        ((s as Record<string, unknown>).dir === "asc" || (s as Record<string, unknown>).dir === "desc"),
    );
  }
  if (Array.isArray(obj.visibleFields)) {
    out.visibleFields = obj.visibleFields.filter((x): x is string => typeof x === "string");
  }
  return out;
}

/* ------------------------------ 持久化多视图（Saved Views） ------------------------------ */

export const COLLECTION_PAGE_SIZE = 100;

export const SAVED_VIEW_LAYOUTS = [
  "table",
  "kanban",
  "calendar",
  "list",
  "gallery",
  "timeline",
] as const;
export type SavedViewLayout = (typeof SAVED_VIEW_LAYOUTS)[number];

export const VIEW_LAYOUT_LABELS: Record<SavedViewLayout, string> = {
  table: "表格",
  kanban: "看板",
  calendar: "日历",
  list: "列表",
  gallery: "画廊",
  timeline: "时间线",
};

export interface SavedViewFilterRule {
  id?: string;
  field: string;
  op: string;
  value?: unknown;
}

export interface SavedViewFilterGroup {
  combinator: "and" | "or";
  rules: Array<SavedViewFilterRule | SavedViewFilterGroup>;
}

export interface SavedViewSpec {
  id: string;
  name: string;
  layout: SavedViewLayout;
  filters?: SavedViewFilterRule[];
  filterGroup?: SavedViewFilterGroup;
  sorts?: Array<{ field: string; dir: "asc" | "desc" }>;
  groupBy?: string | null;
  visibleFields?: string[];
  cardCoverField?: string | null;
  dateField?: string | null;
  endDateField?: string | null;
  calculations?: Record<string, CalcType>;
  columnWidths?: Record<string, number>;
  hideEmpty?: boolean;
}

export function collectionPageRoute(route: ParsedRoute, collectionId: string, inline: boolean) {
  if (!inline && route.kind === "page" && route.nodeId === collectionId) return route;
}

export function resolveCollectionView(views: SavedViewSpec[], localViewId: string, routeViewId?: string): SavedViewSpec {
  return views.find((view) => view.id === routeViewId) ??
    views.find((view) => view.id === localViewId) ?? views[0]!;
}

export function createDefaultSavedViews(legacy?: CollectionViewsProps): SavedViewSpec[] {
  const legacyFilters = legacy?.filter?.map((r) => ({
    id: r.id,
    field: r.field,
    op: r.op,
    value: r.value,
  }));
  return [
    {
      id: "table",
      name: "表格",
      layout: "table",
      ...(legacyFilters?.length ? { filters: legacyFilters } : {}),
      ...(legacy?.sort?.length ? { sorts: legacy.sort } : {}),
      ...(legacy?.groupBy !== undefined ? { groupBy: legacy.groupBy } : {}),
      ...(legacy?.visibleFields?.length ? { visibleFields: legacy.visibleFields } : {}),
      ...(legacy?.calculations && Object.keys(legacy.calculations).length > 0
        ? { calculations: legacy.calculations }
        : {}),
      ...(legacy?.columnWidths && Object.keys(legacy.columnWidths).length > 0
        ? { columnWidths: legacy.columnWidths }
        : {}),
    },
    {
      id: "kanban",
      name: "看板",
      layout: "kanban",
      ...(legacy?.kanbanGroupBy !== undefined ? { groupBy: legacy.kanbanGroupBy } : {}),
    },
    { id: "calendar", name: "日历", layout: "calendar" },
    { id: "list", name: "列表", layout: "list" },
  ];
}

export function isSavedViewLayout(val: unknown): val is SavedViewLayout {
  return typeof val === "string" && (SAVED_VIEW_LAYOUTS as readonly string[]).includes(val);
}

export function readSavedViews(nodeProps?: Record<string, unknown>): SavedViewSpec[] | null {
  const raw = nodeProps?.savedViews;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: SavedViewSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id.trim() || seen.has(obj.id)) continue;
    if (typeof obj.name !== "string" || !obj.name.trim()) continue;
    if (!isSavedViewLayout(obj.layout)) continue;
    seen.add(obj.id);
    const spec: SavedViewSpec = {
      id: obj.id,
      name: obj.name.trim(),
      layout: obj.layout,
    };
    if (Array.isArray(obj.filters)) {
      spec.filters = obj.filters.filter(
        (r): r is SavedViewFilterRule =>
          Boolean(r) &&
          typeof r === "object" &&
          typeof (r as Record<string, unknown>).field === "string" &&
          typeof (r as Record<string, unknown>).op === "string",
      );
    }
    if (obj.filterGroup && typeof obj.filterGroup === "object" && !Array.isArray(obj.filterGroup)) {
      const fg = obj.filterGroup as Record<string, unknown>;
      if ((fg.combinator === "and" || fg.combinator === "or") && Array.isArray(fg.rules)) {
        spec.filterGroup = fg as unknown as SavedViewFilterGroup;
      }
    }
    if (Array.isArray(obj.sorts)) {
      spec.sorts = obj.sorts.filter(
        (s): s is { field: string; dir: "asc" | "desc" } =>
          Boolean(s) &&
          typeof s === "object" &&
          typeof (s as Record<string, unknown>).field === "string" &&
          ((s as Record<string, unknown>).dir === "asc" || (s as Record<string, unknown>).dir === "desc"),
      );
    }
    if (typeof obj.groupBy === "string" || obj.groupBy === null) spec.groupBy = obj.groupBy;
    if (Array.isArray(obj.visibleFields)) {
      spec.visibleFields = obj.visibleFields.filter((x): x is string => typeof x === "string");
    }
    if (typeof obj.cardCoverField === "string" || obj.cardCoverField === null) {
      spec.cardCoverField = obj.cardCoverField;
    }
    if (typeof obj.dateField === "string" || obj.dateField === null) spec.dateField = obj.dateField;
    if (typeof obj.endDateField === "string" || obj.endDateField === null) {
      spec.endDateField = obj.endDateField;
    }
    if (obj.calculations && typeof obj.calculations === "object" && !Array.isArray(obj.calculations)) {
      const calcs: Record<string, CalcType> = {};
      for (const [k, v] of Object.entries(obj.calculations as Record<string, unknown>)) {
        if (typeof v === "string" && v in CALC_LABELS) calcs[k] = v as CalcType;
      }
      spec.calculations = calcs;
    }
    if (obj.columnWidths && typeof obj.columnWidths === "object" && !Array.isArray(obj.columnWidths)) {
      const widths: Record<string, number> = {};
      for (const [k, v] of Object.entries(obj.columnWidths as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) widths[k] = v;
      }
      spec.columnWidths = widths;
    }
    if (typeof obj.hideEmpty === "boolean") spec.hideEmpty = obj.hideEmpty;
    out.push(spec);
  }
  return out.length > 0 ? out : null;
}

export function normalizeRelationArray(raw: unknown): string[] {
  if (typeof raw === "string") {
    return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  }
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}
