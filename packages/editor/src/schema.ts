import { getSchema as buildSchema } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { synoExtensions } from "./extensions.js";

let cached: Schema | null = null;

/**
 * 全局唯一的 ProseMirror schema。
 * 必须在任何 Editor / Yjs 绑定创建之前拿到，且各处共享同一个实例——
 * 两个结构等价但引用不同的 Schema 会让节点相等判断失效。
 */
export function getSchema(): Schema {
  cached ??= buildSchema(synoExtensions());
  return cached;
}
