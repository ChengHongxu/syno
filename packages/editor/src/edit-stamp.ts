/**
 * 编辑戳：把「这一笔是谁敲的」写进块属性。
 *
 * 设计 §3.3 的痕迹层依赖块上的 author / lastEdit 是**数据**，不是渲染时猜的。
 * 落库时 normalizeTree 只能按整次提交的主体兜底 —— 一次协作提交里
 * 可能既有 Agent 改的块，又有人类改的块，整篇盖同一个作者就全错了。
 * 所以在编辑器里当场标：
 *
 * - 新块（blockId 上一版没有）：author 与 lastEdit 都记为本人；
 * - 已有块内容变了：只改 lastEdit，author 保持「谁最初写的」；
 * - 远端（Yjs）渲染进来的事务不标 —— 那些是别人敲的，不是本机的我。
 *
 * 与 BlockIdAssigner 一样用 appendTransaction 写属性：setNodeMarkup 不产生
 * 内容节点，不污染协作历史，也不进撤销栈。
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_AUTHOR, BLOCK_LAST_EDIT, BLOCK_ID, BLOCK_NODE_TYPES } from "./extensions.js";
import { isRemoteChange } from "./remote-change.js";

export const EditStampKey = new PluginKey<boolean>("editStamp");

export interface EditStampOptions {
  /** 当前用户 principal id。为空时不标（主体还没取到）。 */
  selfId: () => string;
}

/**
 * 块的内容指纹：只看这一块自己，不看子树。
 *
 * 看子树的话，改一个列表项会让整条祖先链都「变了」，
 * 于是 lastEdit 一路刷到根，痕迹层就没法区分「动的是哪一块」。
 */
function signature(node: PMNode): string {
  if (node.isTextblock) return node.textContent;
  if (node.type.isLeaf) {
    const { alt, src, title, width, align, caption } = node.attrs as Record<string, unknown>;
    return JSON.stringify([
      node.type.name,
      src ?? null,
      alt ?? null,
      title ?? null,
      width ?? null,
      align ?? null,
      caption ?? null,
    ]);
  }
  if (node.type.name === "toggle") {
    const titleText = node.firstChild?.type.name === "toggleTitle" ? node.firstChild.textContent : "";
    return JSON.stringify(["toggle", node.childCount, titleText]);
  }
  return JSON.stringify(["c", node.type.name, node.childCount]);
}

function indexById(doc: PMNode): Map<string, string> {
  const out = new Map<string, string>();
  doc.descendants((node) => {
    if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
    const id = node.attrs[BLOCK_ID] as string | null;
    if (id) out.set(id, signature(node));
    return true;
  });
  return out;
}

/** 纯 ProseMirror 插件，便于脱离视图单测 */
export function editStampPlugin(options: EditStampOptions): Plugin<boolean> {
  return new Plugin<boolean>({
    key: EditStampKey,

    appendTransaction(trs, oldState, newState) {
      const selfId = options.selfId();
      if (!selfId) return null;
      // 远端合并、镜像加载、首次渲染都不算「我敲的」
      if (!trs.some((tr) => tr.docChanged && !isRemoteChange(tr))) return null;

      const prev = indexById(oldState.doc);
      const changes: Array<{ pos: number; isNew: boolean }> = [];
      newState.doc.descendants((node, pos) => {
        if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
        const id = node.attrs[BLOCK_ID] as string | null;
        if (!id) return true; // 由 BlockIdAssigner 稍后补 ID，下一轮再标
        const before = prev.get(id);
        if (before === undefined) {
          // 新块：两个属性都要写，author 不能是 Empty 兜底
          const attrs = node.attrs as Record<string, unknown>;
          if (attrs[BLOCK_AUTHOR] !== selfId || attrs[BLOCK_LAST_EDIT] !== selfId) {
            changes.push({ pos, isNew: true });
          }
          return true;
        }
        if (before !== signature(node)) {
          if ((node.attrs[BLOCK_LAST_EDIT] as string | null) !== selfId) {
            changes.push({ pos, isNew: false });
          }
        }
        return true;
      });
      if (changes.length === 0) return null;

      const tr = newState.tr;
      // setNodeMarkup 不改节点尺寸，位置在下标遍历期间保持有效。
      // 每次写都重新取 node：同一个事务里后面的 setNodeMarkup 已改了 attrs。
      for (const { pos, isNew } of changes) {
        const node = tr.doc.nodeAt(pos);
        if (!node) continue;
        const attrs: Record<string, unknown> = { ...node.attrs, [BLOCK_LAST_EDIT]: selfId };
        if (isNew) attrs[BLOCK_AUTHOR] = selfId;
        tr.setNodeMarkup(pos, undefined, attrs);
      }
      tr.setMeta("addToHistory", false);
      return tr;
    },
  });
}

export const EditStamp = Extension.create<EditStampOptions>({
  name: "editStamp",

  addOptions() {
    return { selfId: () => "" };
  },

  addProseMirrorPlugins() {
    return [editStampPlugin(this.options)];
  },
});
