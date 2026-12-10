/**
 * 块 ID 兜底补发。
 *
 * 为什么需要：块树落库时（assignBlockIds）已经会给缺失的块补 ID，
 * 但那是「保存那一刻」才发生的。编辑器运行期间，用户新敲出的段落、
 * 回车拆出的新块、粘贴进来的块，都没有 blockId —— 拖拽把手、块引用、
 * Agent 定点改写全都靠 blockId 定位，缺了就拖不动。
 *
 * 所以这里在每次文档变化后补一次：尺寸不变的 setNodeMarkup，
 * 不产生内容节点，不污染协作历史，也不会让 Yjs 那边多出一次可见编辑。
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_ID, BLOCK_NODE_TYPES } from "./extensions.js";
import { isRemoteChange } from "./remote-change.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 与 @syno/shared 的 ulid() 同构：独立内置避免 Rollup 将 @syno/shared 与 @syno/blocks/zod 合并进编辑器首包 */
export function generateBlockUlid(now = Date.now()): string {
  let ts = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  let rand = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      rand += CROCKFORD[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return (ts + rand).slice(0, 26);
}

export const BlockIdKey = new PluginKey<boolean>("blockIdAssigner");

/** 判断本次文档变化是否仅为单个既有块内的纯行内编辑（无块拆分/插入/删改 ID） */
function isPureSingleBlockInlineEdit(oldParent: PMNode, newParent: PMNode): boolean {
  if (oldParent.childCount !== newParent.childCount) return false;
  const count = oldParent.childCount;
  let diffIdx = -1;
  for (let i = 0; i < count; i++) {
    if (oldParent.child(i) !== newParent.child(i)) {
      if (diffIdx !== -1) return false;
      diffIdx = i;
    }
  }
  if (diffIdx === -1) return true;
  const oldChild = oldParent.child(diffIdx);
  const newChild = newParent.child(diffIdx);
  if (oldChild.type !== newChild.type) return false;
  if (oldChild.attrs[BLOCK_ID] !== newChild.attrs[BLOCK_ID]) return false;
  if (BLOCK_NODE_TYPES.has(newChild.type.name) && !newChild.attrs[BLOCK_ID]) return false;
  if (newChild.isTextblock || newChild.type.isLeaf) return true;
  return isPureSingleBlockInlineEdit(oldChild, newChild);
}

/** 纯 ProseMirror 插件，便于脱离编辑器视图单测 */
export function blockIdPlugin(): Plugin<boolean> {
  // 记录已校验「所有块 ID 齐全且唯一」的不可变 PMNode 文档实例，避免每次纯打字都遍历千块文档
  const cleanDocs = new WeakSet<PMNode>();

  return new Plugin<boolean>({
    key: BlockIdKey,

    appendTransaction(trs, oldState, newState) {
      // 协作层渲染进来的内容不补 ID。Yjs 片段为空时 y-tiptap 会让 ProseMirror
      // 自动填一个空段落；若这里给它补上 ID，它就和「空文档」不同了，
      // y-tiptap 会把它写回 Yjs，服务端同步到后合并成正文顶部多一个空段 ——
      // 每次在新浏览器里打开文档都多一个。远端块本来就带 ID，也无需再补。
      if (!trs.some((tr) => tr.docChanged && !isRemoteChange(tr))) return null;

      // 快路径：旧文档已验证所有块 ID 合法唯一，且本次仅为单块内行内打字，跳过全文档扫描
      if (cleanDocs.has(oldState.doc) && isPureSingleBlockInlineEdit(oldState.doc, newState.doc)) {
        cleanDocs.add(newState.doc);
        return null;
      }

      const assignPositions: number[] = [];
      const firstSeen = new Map<string, { pos: number; empty: boolean }>();
      newState.doc.descendants((node, pos) => {
        if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
        const id = node.attrs[BLOCK_ID] as string | null | undefined;
        if (!id) {
          assignPositions.push(pos);
          return !node.isTextblock && !node.type.isLeaf;
        }
        const prev = firstSeen.get(id);
        if (!prev) {
          firstSeen.set(id, { pos, empty: node.content.size === 0 });
        } else if (prev.empty && node.content.size > 0) {
          // 段首回车会在上方拆出同 blockId 的空段落：把原 ID 留给带正文的那一段，给上方空段落发新 ID
          assignPositions.push(prev.pos);
          firstSeen.set(id, { pos, empty: false });
        } else {
          assignPositions.push(pos);
        }
        return !node.isTextblock && !node.type.isLeaf;
      });
      if (assignPositions.length === 0) {
        cleanDocs.add(newState.doc);
        return null;
      }

      const tr = newState.tr;
      for (const pos of assignPositions) {
        const node = tr.doc.nodeAt(pos);
        if (!node) continue;
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, [BLOCK_ID]: generateBlockUlid() });
      }
      // 这是补元数据，不是用户输入：不标记为「改动」，避免影响撤销语义
      tr.setMeta("addToHistory", false);
      cleanDocs.add(tr.doc);
      return tr;
    },
  });
}

export const BlockIdAssigner = Extension.create({
  name: "blockIdAssigner",

  addProseMirrorPlugins() {
    return [blockIdPlugin()];
  },
});
