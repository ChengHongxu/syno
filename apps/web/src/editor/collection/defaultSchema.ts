/**
 * 新建集合的初始字段定义（D-24）。
 *
 * 集合节点创建后必须有合法的 `props.schema`，否则 collection.query /
 * updateSchema 一律报「集合缺少合法的字段定义」。这里给出最小可用的一组：
 * 第一个 text 字段（服务端 deriveTitle 用它派生记录标题），一个 status
 * 单选用来立刻能切看板视图。历史上已经存在但缺 schema 的空集合也复用这份
 * 定义自动补齐。
 */

import { callOp } from "../../lib/api.ts";

export interface DefaultField {
  id: string;
  name: string;
  type: "text" | "select";
  options?: string[];
}

export const DEFAULT_COLLECTION_FIELDS: DefaultField[] = [
  { id: "name", name: "名称", type: "text" },
  { id: "status", name: "状态", type: "select", options: ["待办", "进行中", "已完成"] },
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
