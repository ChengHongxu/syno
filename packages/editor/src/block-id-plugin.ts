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
import { ulid } from "@syno/shared";
import { BLOCK_ID, BLOCK_NODE_TYPES } from "./extensions.js";

export const BlockIdKey = new PluginKey<boolean>("blockIdAssigner");

export const BlockIdAssigner = Extension.create({
  name: "blockIdAssigner",

  addProseMirrorPlugins() {
    return [
      new Plugin<boolean>({
        key: BlockIdKey,

        appendTransaction(trs, _oldState, newState) {
          if (!trs.some((tr) => tr.docChanged)) return null;

          const missing: number[] = [];
          newState.doc.descendants((node, pos) => {
            if (BLOCK_NODE_TYPES.has(node.type.name) && !node.attrs[BLOCK_ID]) missing.push(pos);
            return true;
          });
          if (missing.length === 0) return null;

          const tr = newState.tr;
          for (const pos of missing) {
            const node = tr.doc.nodeAt(pos);
            if (!node) continue;
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, [BLOCK_ID]: ulid() });
          }
          // 这是补元数据，不是用户输入：不标记为「改动」，避免影响撤销语义
          tr.setMeta("addToHistory", false);
          return tr;
        },
      }),
    ];
  },
});
