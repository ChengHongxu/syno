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
import { z } from "zod";
import type { NodeRow } from "@syno/db";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { toNodeView, type NodeView } from "./nodes.js";

const FIELD_TYPES = ["text", "number", "select", "multiSelect", "date", "person", "checkbox", "url"] as const;
type FieldType = (typeof FIELD_TYPES)[number];

const FieldSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  type: z.enum(FIELD_TYPES),
  options: z.array(z.string().max(64)).optional().describe("select / multiSelect 的可选值"),
});

type Field = z.output<typeof FieldSchema>;

const SchemaSchema = z.object({
  fields: z.array(FieldSchema).max(100),
});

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

async function loadCollection(c: import("pg").PoolClient, collectionId: string): Promise<{ row: NodeRow; fields: Field[] }> {
  const res = await c.query<NodeRow>("select * from nodes where id = $1 and deleted_at is null", [collectionId]);
  const row = res.rows[0];
  if (!row) throw new AppError("not_found", "集合不存在");
  if (row.type !== "collection") throw new AppError("bad_request", "目标节点不是集合");
  const parsed = SchemaSchema.safeParse(row.props["schema"]);
  if (!parsed.success) {
    throw new AppError("bad_request", "集合缺少合法的字段定义（props.schema）", parsed.error.issues);
  }
  return { row, fields: parsed.data.fields };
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
      if (typeof raw !== "string") throw badValue(field, "应为 ISO 日期字符串");
      const t = Date.parse(raw);
      if (Number.isNaN(t)) throw badValue(field, "无法解析的日期");
      return new Date(t).toISOString();
    }

    case "select": {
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
  }
}

function assertOption(field: Field, value: string): void {
  // 未定义 options 时不做枚举限制（自由标签场景）
  if (field.options && !field.options.includes(value)) {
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
    const value = normalizeFieldValue(field, raw);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/* --------------------------- collection.query --------------------------- */

const FilterSchema = z.object({
  field: z.string(),
  op: z.enum(["eq", "neq", "contains", "empty", "notEmpty", "gt", "lt"]),
  value: z.unknown().optional(),
});

const SortSchema = z.object({
  field: z.string(),
  dir: z.enum(["asc", "desc"]).default("asc"),
});

type Filter = z.output<typeof FilterSchema>;

/** 在内存里判断一条记录是否命中筛选。字段少时比拼 SQL 更快也更安全。 */
function matches(rec: Record<string, unknown>, f: Filter): boolean {
  const v = rec[f.field];
  const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

  switch (f.op) {
    case "empty":
      return empty;
    case "notEmpty":
      return !empty;
    case "eq":
      return !empty && String(v) === String(f.value);
    case "neq":
      return empty ? String(f.value) !== "" : String(v) !== String(f.value);
    case "contains":
      if (empty) return false;
      if (Array.isArray(v)) return v.some((x) => String(x).includes(String(f.value)));
      return String(v).includes(String(f.value));
    case "gt":
    case "lt": {
      if (empty) return false;
      const a = typeof v === "number" ? v : Date.parse(String(v));
      const b = typeof f.value === "number" ? f.value : Number(f.value);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      return f.op === "gt" ? a > b : a < b;
    }
  }
}

function compare(a: unknown, b: unknown): number {
  const ea = a === undefined || a === null;
  const eb = b === undefined || b === null;
  // 空值永远排最后，不论升降序 —— 否则升序时满屏空行挡在最前面
  if (ea && eb) return 0;
  if (ea) return 1;
  if (eb) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a).localeCompare(String(b), "zh-Hans-CN");
}

export const collectionQuery = defineOp({
  name: "collection.query",
  title: "查询集合记录",
  description:
    "读取集合（collection）的字段定义与一页记录。可按字段筛选、排序。用于表格视图，" +
    "也是 Agent 读取结构化数据的入口。分页按游标（nextCursor），不要把 limit 调大当全量用。" +
    "只读操作。",
  input: z.object({
    collectionId: z.string(),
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
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, _ctx, c) {
    const { fields } = await loadCollection(c, input.collectionId);

    // 游标按 sort_key 取下一页；字段筛选与排序在内存里做，
    // 因为字段值都在同一列 JSONB 里，前端一页 50 行足够快。
    const res = await c.query<NodeRow>(
      `select * from nodes
        where parent_id = $1 and type = 'record' and deleted_at is null
          and ($2::text is null or sort_key > $2)
        order by sort_key
        limit $3`,
      [input.collectionId, input.cursor ?? null, input.limit + 1],
    );

    const hasMore = res.rows.length > input.limit;
    const page = hasMore ? res.rows.slice(0, input.limit) : res.rows;
    let rows = page.map(toRecordView);

    for (const f of input.filters ?? []) rows = rows.filter((r) => matches(r.props, f));

    if (input.sorts?.length) {
      rows = [...rows].sort((a, b) => {
        for (const s of input.sorts ?? []) {
          const r = compare(a.props[s.field], b.props[s.field]);
          if (r !== 0) return s.dir === "asc" ? r : -r;
        }
        return 0;
      });
    }

    const countRes = await c.query<{ n: string }>(
      "select count(*)::text as n from nodes where parent_id = $1 and type = 'record' and deleted_at is null",
      [input.collectionId],
    );

    return {
      fields,
      rows,
      nextCursor: hasMore ? (page[page.length - 1]?.sort_key ?? null) : null,
      total: Number(countRes.rows[0]?.n ?? 0),
    };
  },
});

/* ---------------------------- record.create ---------------------------- */

async function nextSortKey(c: import("pg").PoolClient, collectionId: string): Promise<string> {
  const res = await c.query<{ sort_key: string }>(
    "select sort_key from nodes where parent_id = $1 order by sort_key desc limit 1",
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
  }),
  output: z.object({ record: z.custom<RecordView>(), node: z.custom<NodeView>() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.collectionId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const { row: collection, fields } = await loadCollection(c, input.collectionId);
    const props = normalizeRecordProps(fields, input.values);
    const title = deriveTitle(fields, props, "未命名记录");
    const sortKey = await nextSortKey(c, input.collectionId);

    const res = await c.query<NodeRow>(
      `insert into nodes
        (id, workspace_id, space_id, parent_id, type, title, props, sort_key, created_by, updated_by)
       values ($1,$2,$3,$4,'record',$5,$6::jsonb,$7,$8,$8)
       returning *`,
      [
        ulid(),
        ctx.principal.workspace_id,
        collection.space_id,
        input.collectionId,
        title,
        JSON.stringify(props),
        sortKey,
        ctx.principal.id,
      ],
    );
    const created = res.rows[0]!;

    await recordChange(c, ctx, {
      op: "record.create",
      riskClass: 1,
      nodeId: created.id,
      payload: { recordId: created.id, collectionId: input.collectionId, values: props },
      inverse: { kind: "record.delete", recordId: created.id },
    });

    return { record: toRecordView(created), node: toNodeView(created) };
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
  output: z.object({ record: z.custom<RecordView>() }),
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

    await recordChange(c, ctx, {
      op: "record.update",
      riskClass: 1,
      nodeId: input.recordId,
      payload: { recordId: input.recordId, before, after: merged },
      inverse: { kind: "record.update", recordId: input.recordId, values: before },
    });

    return { record: toRecordView(updated.rows[0]!) };
  },
});
