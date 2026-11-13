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

export const FRAGMENT = "content";

/** 块树 → 新建的 Y.Doc（用于初始化一个协作会话） */
export function treeToYDoc(tree: BlockTree, schema: Schema): Y.Doc {
  const doc = new Y.Doc();
  // 第二个参数是 PM JSON；fragment 名固定为 content，服务端落库按这个名字读
  prosemirrorJSONToYXmlFragment(schema, treeToDoc(tree, schema), doc.getXmlFragment(FRAGMENT));
  return doc;
}

/** Y.Doc → 块树。用于落库、导出、以及「协作后数据是否仍然合法」的断言。 */
export function yDocToTree(ydoc: Y.Doc, schema: Schema, opts: { authorFallback?: string | null } = {}): BlockTree {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  if (fragment.length === 0) return { version: 1, root: [], blocks: {} };
  const json = yDocToProsemirrorJSON(ydoc, FRAGMENT);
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
