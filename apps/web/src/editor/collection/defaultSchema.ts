/**
 * 新建集合的初始字段定义（D-24 / N4）。
 *
 * 集合节点创建后必须有合法的 `props.schema`，否则 collection.query /
 * updateSchema 一律报「集合缺少合法的字段定义」。这里给出最小可用的一组：
 * 第一个 text 字段（服务端 deriveTitle 用它派生记录标题），一个 status
 * 状态字段（三阶段默认选项）用来立刻能切看板视图与表格分组。
 */

import { callOp } from "../../lib/api.ts";

export interface DefaultField {
  id: string;
  name: string;
  type: "text" | "select" | "status" | "date";
  options?: Array<string | { label: string; color?: string; group?: "todo" | "in_progress" | "complete" }>;
}

export const DEFAULT_COLLECTION_FIELDS: DefaultField[] = [
  { id: "name", name: "名称", type: "text" },
  {
    id: "status",
    name: "状态",
    type: "status",
    options: [
      { label: "未开始", color: "gray", group: "todo" },
      { label: "进行中", color: "blue", group: "in_progress" },
      { label: "已完成", color: "green", group: "complete" },
    ],
  },
];

/** 文档内联数据库（/database）初始列：名称 / 状态 / 优先级 / 日期 */
export const INLINE_DATABASE_DEFAULT_FIELDS: DefaultField[] = [
  ...DEFAULT_COLLECTION_FIELDS,
  {
    id: "priority",
    name: "优先级",
    type: "select",
    options: [
      { label: "高", color: "red" },
      { label: "中", color: "yellow" },
      { label: "低", color: "gray" },
    ],
  },
  { id: "date", name: "日期", type: "date" },
];

/** 服务端在缺 schema 时抛出的消息前缀，用来识别「需要自动初始化」的情况 */
export const MISSING_SCHEMA_HINT = "缺少合法的字段定义";

function isMissingSchema(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return msg.includes(MISSING_SCHEMA_HINT);
}

/**
 * 历史遗留的空集合没有 `props.schema`，`collection.query` 会直接报错。
 * 这里在首次读取失败时补写默认字段定义后重试一次 —— 只重试一次，
 * 避免 schema 写入成功后仍读不到时死循环。
 */
export async function withDefaultSchema<T>(
  collectionId: string,
  token: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!isMissingSchema(err)) throw err;
    await callOp("collection.updateSchema", {
      collectionId,
      fields: DEFAULT_COLLECTION_FIELDS,
    }, token);
    return await run();
  }
}
