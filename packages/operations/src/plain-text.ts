import type { Pool, PoolClient } from "pg";
import { isBlockTree, treeText } from "@syno/blocks";

/**
 * 运行期检测 nodes.plain_text（由迁移 0027 引入）是否存在。
 *
 * Expand-and-Contract 滚动升级或旧快照演练期间，新代码可能暂时运行在尚未执行 0027 的库上；
 * 一旦检测到列存在，便按 Pool 维度永久缓存（后续零额外 SQL 开销）。
 */
const poolsWithPlainText = new WeakSet<Pool>();

export async function hasNodesPlainTextColumn(c: PoolClient, pool?: Pool): Promise<boolean> {
  if (pool && poolsWithPlainText.has(pool)) return true;
  const res = await c.query<{ exists: boolean }>(
    `select exists (
       select 1
         from pg_attribute
        where attrelid = 'nodes'::regclass
          and attname = 'plain_text'
          and not attisdropped
     ) as exists`,
  );
  const ok = Boolean(res.rows[0]?.exists);
  if (ok && pool) poolsWithPlainText.add(pool);
  return ok;
}

/** 仅用于页面外观/集合元数据的内部属性键，不参与全文检索索引 */
const SKIPPED_PROP_KEYS = new Set([
  "pageStyle",
  "icon",
  "cover",
  "coverPos",
  "favorite",
  "savedViews",
  "schema",
  "templates",
  "_revisionLabel",
  "viewConfig",
  "locked",
]);

/** 嵌套对象中常见的样式/展示噪音键 */
const SKIPPED_NESTED_KEYS = new Set([
  "color",
  "bg",
  "background",
  "style",
  "locked",
  "includeTime",
  "width",
  "height",
]);

function collectPropValueText(value: unknown, out: string[], depth: number): void {
  if (value === null || value === undefined || depth > 3) return;
  if (typeof value === "string") {
    const clean = value.replace(/\s+/g, " ").trim();
    if (clean) out.push(clean);
    return;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) out.push(String(value));
    return;
  }
  if (typeof value === "boolean") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPropValueText(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // 日期范围字段：{ start, end?, includeTime? }
    if (typeof obj["start"] === "string") {
      const start = obj["start"].trim();
      if (start) out.push(start);
      if (typeof obj["end"] === "string" && obj["end"].trim()) {
        out.push(obj["end"].trim());
      }
      return;
    }
    // 选项 / 链接对象：{ label?, title?, name?, value?, url? }
    const semanticKeys = ["label", "title", "name", "url", "value"];
    let matchedSemantic = false;
    for (const k of semanticKeys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        out.push(v.replace(/\s+/g, " ").trim());
        matchedSemantic = true;
      } else if (typeof v === "number" && Number.isFinite(v)) {
        out.push(String(v));
        matchedSemantic = true;
      }
    }
    if (matchedSemantic) return;

    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith("_") || SKIPPED_PROP_KEYS.has(k) || SKIPPED_NESTED_KEYS.has(k)) continue;
      collectPropValueText(v, out, depth + 1);
    }
  }
}

/** 从块树提取纯文本；非块树时安全返回空串 */
export function extractBlockTreePlainText(doc: unknown): string {
  if (!isBlockTree(doc)) return "";
  return treeText(doc);
}

/**
 * 从集合记录（或带自定义属性的节点）的 props 中提取可检索纯文本：
 * 抽取字符串、数值、选项、日期、URL 等业务字段值，跳过页面样式与集合架构等内部元信息键。
 */
export function recordPropsToPlainText(props: unknown): string {
  if (!props || typeof props !== "object" || Array.isArray(props)) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
    if (key.startsWith("_") || SKIPPED_PROP_KEYS.has(key)) continue;
    collectPropValueText(value, parts, 0);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * 组合块树正文与结构化属性值为 nodes.plain_text：
 * - 同时存在正文与属性值时以换行拼接；
 * - 仅存在其一时返回对应非空文本；
 * - 均为空时：若存在块树返回 ""（保持与旧版 treeText 兼容），否则返回 null。
 */
export function buildNodePlainText(doc: unknown, props?: unknown): string | null {
  const body = extractBlockTreePlainText(doc).trim();
  const propsText = recordPropsToPlainText(props);
  if (body && propsText) return `${body}\n${propsText}`;
  if (body) return body;
  if (propsText) return propsText;
  return isBlockTree(doc) ? "" : null;
}
