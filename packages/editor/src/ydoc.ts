/**
 * 块树 ⇄ Y.Doc。
 *
 * Yjs 只是传输与合并的载体，不是真相。真正的落库发生在服务端：
 * 节流地把 Y.XmlFragment 投影回块树，再与上一版做块级 diff。
 * 因此这里只做两件事：把块树灌进 Y.Doc（协作会话起点），
 * 以及从 Y.Doc 读回块树（落库与测试）。
 *
 * 表名与字段名（yjs_snapshots.fragment）在服务端固定为 "content"，
 * 客户端不要自定义，否则两端会在同一个文档里各写一半。
 */
import * as Y from "yjs";
import { prosemirrorJSONToYDoc, prosemirrorJSONToYXmlFragment, yDocToProsemirrorJSON } from "y-prosemirror";
import type { Schema } from "@tiptap/pm/model";
import type { BlockTree } from "@syno/blocks";
import { docToTree, treeToDoc } from "./codec.js";
import { BLOCK_ID } from "./extensions.js";
import { ulid } from "@syno/shared";

export const FRAGMENT = "content";

/**
 * 块树 → 新建的 Y.Doc（用于初始化一个协作会话）。
 *
 * clientId 决定这批结构在 Yjs 里的身份。同一篇文档的播种必须用同一个 id：
 * 服务端在二进制缺失时会重新播种，如果每次换随机 clientID，重播的整棵
 * 块树会被当成「另一个客户端并发插入的同样内容」合并进来——块 ID 重复，
 * 投影回块树直接失败，文档从此再也存不进去。
 * 固定 id 之后，重播的结构与库里已有的 (client, clock) 完全重合，合并是空操作。
 * 注意必须在写入内容之前设定：内容一旦用旧 id 写进去，事后再改 ID 无效。
 * Yjs 的 Doc 构造函数不认 clientID 选项（13.x 里始终随机生成），只能构造后覆盖。
 */
export function treeToYDoc(tree: BlockTree, schema: Schema, opts: { clientId?: number } = {}): Y.Doc {
  const doc = new Y.Doc();
  if (opts.clientId !== undefined) doc.clientID = opts.clientId;
  // 第二个参数是 PM JSON；fragment 名固定为 content，服务端落库按这个名字读
  prosemirrorJSONToYXmlFragment(schema, treeToDoc(tree, schema), doc.getXmlFragment(FRAGMENT));
  return doc;
}

/**
 * 由节点 ID 推出一个稳定的播种 clientID。
 * 只需稳定、不要求唯一：不同文档撞上同一个 id 也不会互相影响，
 * 因为每个 Y.Doc 的时钟各自从 0 开始，合并只发生在同一篇文档里。
 */
export function seedClientId(nodeId: string): number {
  // FNV-1a 32 位
  let h = 0x811c9dc5;
  for (let i = 0; i < nodeId.length; i++) {
    h ^= nodeId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // Yjs 允许 0..2^32-1，但 0 与部分实现的哨兵值混用，避开
  return (h >>> 0) || 1;
}

/** 兼容旧版 Y.Doc JSON：缺少 toggleTitle 的旧 toggle 节点自动补出标题槽 */
function normalizeLegacyPMJson(node: Record<string, unknown>): Record<string, unknown> {
  const rawContent = Array.isArray(node["content"])
    ? (node["content"] as Record<string, unknown>[]).map(normalizeLegacyPMJson)
    : undefined;

  if (node["type"] === "toggle") {
    const attrs = { ...((node["attrs"] as Record<string, unknown> | undefined) ?? {}) };
    const content = rawContent ? [...rawContent] : [];
    const hasTitle = content.length > 0 && content[0]?.["type"] === "toggleTitle";
    if (!hasTitle) {
      const legacySummary = typeof attrs["summary"] === "string" ? attrs["summary"] : "";
      const titleNode: Record<string, unknown> = legacySummary
        ? { type: "toggleTitle", content: [{ type: "text", text: legacySummary }] }
        : { type: "toggleTitle" };
      content.unshift(titleNode);
      if (content.length === 1) {
        content.push({ type: "paragraph", attrs: { [BLOCK_ID]: null } });
      }
    }
    delete attrs["summary"];
    return { ...node, attrs, content };
  }

  return rawContent ? { ...node, content: rawContent } : node;
}

/**
 * 原地迁移旧版 Y.Doc 里的 toggle 节点（`attrs.summary` + `block+` → `toggleTitle block+`）。
 * 服务端在加载既有协作快照时调用，返回是否发生了迁移。
 */
export function migrateLegacyYDoc(ydoc: Y.Doc): boolean {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  const targets: Y.XmlElement[] = [];

  const scan = (container: Y.XmlFragment | Y.XmlElement) => {
    for (let i = 0; i < container.length; i++) {
      const child = container.get(i);
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === "toggle") {
        const first = child.length > 0 ? child.get(0) : null;
        if (!(first instanceof Y.XmlElement && first.nodeName === "toggleTitle")) {
          targets.push(child);
        }
      }
      scan(child);
    }
  };
  scan(fragment);

  if (targets.length === 0) return false;

  ydoc.transact(() => {
    for (const el of targets) {
      const rawSummary = el.getAttribute("summary");
      const summary = typeof rawSummary === "string" ? rawSummary : "";
      const titleEl = new Y.XmlElement("toggleTitle");
      if (summary.length > 0) {
        const text = new Y.XmlText();
        text.insert(0, summary);
        titleEl.insert(0, [text]);
      }
      el.insert(0, [titleEl]);
      if (el.length === 1) {
        el.insert(1, [new Y.XmlElement("paragraph")]);
      }
      if (rawSummary !== undefined) {
        el.removeAttribute("summary");
      }
    }
  });
  return true;
}

/** Y.Doc → 块树。用于落库、导出、以及「协作后数据是否仍然合法」的断言。 */
export function yDocToTree(ydoc: Y.Doc, schema: Schema, opts: { authorFallback?: string | null } = {}): BlockTree {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  if (fragment.length === 0) return { version: 1, root: [], blocks: {} };
  const json = normalizeLegacyPMJson(yDocToProsemirrorJSON(ydoc, FRAGMENT));
  const doc = schema.nodeFromJSON(json);
  return docToTree(doc, opts);
}

/**
 * 把整棵树覆盖写进已有 Y.Doc。
 * 仅用于导入/回滚；协作进行中不要调用——那会把别人的增量吃掉。
 * prosemirrorJSONToYDoc 对已有 doc 是「差量应用」，不是整体替换，
 * 所以这里显式先清空 fragment。
 */
export function replaceYDoc(tree: BlockTree, schema: Schema, ydoc: Y.Doc): void {
  ydoc.transact(() => {
    const fragment = ydoc.getXmlFragment(FRAGMENT);
    fragment.delete(0, fragment.length);
    prosemirrorJSONToYXmlFragment(schema, treeToDoc(tree, schema), fragment);
  });
}

/**
 * 删掉顶层重复的块（同一 blockId 出现多次）。
 *
 * 真实事故：服务端在协作二进制缺失时播种了三次（随机 clientID），
 * 三棵一模一样的块树被合并进同一篇文档，块 ID 重复 → 投影回块树直接抛错，
 * 文档从此永远存不进去。删掉多余的副本后，投影能重新通过。
 *
 * 删除是 Yjs 的 delete set，会随状态同步给所有连接方：客户端的 IndexedDB
 * 镜像里那批旧结构因此变成已删除，重连时不会再合并回来。
 * 返回被删掉的块 ID（按出现顺序），空数组表示没有重复。
 */
export function dedupeTopLevelBlocks(ydoc: Y.Doc): string[] {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  const seen = new Map<string, string>();
  const extra: number[] = [];
  const reid: number[] = [];
  const removed: string[] = [];
  for (let i = 0; i < fragment.length; i++) {
    const child = fragment.get(i);
    if (!(child instanceof Y.XmlElement)) continue;
    const id = child.getAttribute(BLOCK_ID);
    if (!id) continue;
    const sig = `${child.nodeName}:${child.toString()}`;
    const prevSig = seen.get(id);
    if (prevSig === undefined) {
      seen.set(id, sig);
    } else if (prevSig === sig) {
      // 完全同构同内容的重复播种副本 → 删除副本
      extra.push(i);
      removed.push(id);
    } else {
      // 内容不同的撞号块（如段首拆分或粘贴副本）→ 绝不删用户正文，改签发新块 ID
      reid.push(i);
    }
  }
  if (extra.length === 0 && reid.length === 0) return removed;
  // 先改号再从后往前删，确保下标不被带偏
  ydoc.transact(() => {
    for (const i of reid) {
      const child = fragment.get(i);
      if (child instanceof Y.XmlElement) child.setAttribute(BLOCK_ID, ulid());
    }
    for (const i of extra.reverse()) fragment.delete(i, 1);
  });
  return removed;
}
