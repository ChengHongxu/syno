import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection, type EditorState, type Selection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  BLOCK_ID,
  deleteBlocks,
  duplicateBlocks,
  isRemoteChange,
  moveBlocksBy,
  rangeIds,
  rootBlockIds,
  topLevelBlockIdAt,
  type BlockRange,
} from "@syno/editor";

export const BlockSelectionKey = new PluginKey<BlockSelectionValue>("blockSelection");

export interface BlockSelectionValue {
  range: BlockRange | null;
}

/**
 * 块选区插件。
 *
 * 选中的是「根层块的连续一段」，和 BlockHandle 的拖拽边界一致。
 * 进入方式两种：按住 Shift 点拖拽把手（从某块起），或者 ⌘⇧A 把光标所在块
 * 作为起点。不做「Shift+点击正文」——那是文本选区的语义，抢过来会让普通的
 * 跨段选取失效，而块级操作真正需要的是一个明确的、可退出的模式。
 *
 * 进入之后：方向键挪选区的头，⇧↑/⇧↓ 或 ⌥↑/⌥↓ 整段上/下移，⌫ 整段删除。
 * 退出：Esc、点正文、点到编辑区外、再按一次 ⌘⇧A。
 */
export const BlockSelection = Extension.create({
  name: "blockSelection",

  // 必须排在 StarterKit 之前：ProseMirror 按插件顺序派发按键，
  // StarterKit 的 Backspace / 方向键会先吃掉事件，块选区就永远收不到。
  // 没有选区时 guard 返回 false，按键照常落到默认行为。
  priority: 1000,

  addProseMirrorPlugins() {
    return [blockSelectionPlugin()];
  },

  addKeyboardShortcuts() {
    const { editor } = this;
    const current = () => BlockSelectionKey.getState(editor.state)?.range ?? null;

    /** 有块选区时接管；没有时返回 false，交给默认的文本行为 */
    const guard = (fn: (range: BlockRange) => boolean) => () => {
      const range = current();
      if (!range) return false;
      return fn(range);
    };

    return {
      // 纯键盘入口：拖拽把手只在悬停时出现，没有这个快捷键，
      // 不用鼠标就永远进不了多选。
      "Mod-Shift-a": () => {
        if (current()) {
          editor.view.dispatch(clearSelection(editor.state));
          return true;
        }
        const blockId = topLevelBlockIdAt(editor.state.doc, editor.state.selection.from);
        if (!blockId) return false;
        editor.view.dispatch(setBlockSelection(editor.state, { anchor: blockId, head: blockId }));
        return true;
      },

      Escape: guard(() => {
        editor.view.dispatch(clearSelection(editor.state));
        editor.view.focus();
        return true;
      }),

      Backspace: guard((range) => {
        const ids = rangeIds(editor.state.doc, range);
        const tr = deleteBlocks(editor.state, ids);
        if (!tr) return false;
        // 删完退出选区模式，并落在文档开头，用户可以继续输入
        editor.view.dispatch(tr.setMeta(BlockSelectionKey, { range: null }).setSelection(cursorAtStart(tr)));
        editor.view.focus();
        return true;
      }),

      Delete: guard((range) => {
        const ids = rangeIds(editor.state.doc, range);
        const tr = deleteBlocks(editor.state, ids);
        if (!tr) return false;
        editor.view.dispatch(tr.setMeta(BlockSelectionKey, { range: null }).setSelection(cursorAtStart(tr)));
        editor.view.focus();
        return true;
      }),

      // 整段移动。BlockShortcut 也绑了这两个键，靠扩展顺序（本扩展在前）先命中。
      // 贴边时 moveRun 什么都不做，但这里仍返回 true —— 否则事件会落到
      // BlockShortcut，把选区里的第一个块单独挪走。
      "Alt-ArrowUp": guard((range) => (moveRun(editor, range, -1), true)),
      "Alt-ArrowDown": guard((range) => (moveRun(editor, range, 1), true)),

      // 块选区是「模式」：方向键挪头，Shift+方向键整段上/下移
      ArrowUp: guard((range) => extendHead(editor, range, -1)),
      ArrowDown: guard((range) => extendHead(editor, range, 1)),
      "Shift-ArrowUp": guard((range) => (moveRun(editor, range, -1), true)),
      "Shift-ArrowDown": guard((range) => (moveRun(editor, range, 1), true)),

      // 复制整段选中块并落在副本上
      "Mod-d": guard((range) => {
        const ids = rangeIds(editor.state.doc, range);
        const res = duplicateBlocks(editor.state, ids);
        if (!res || !res.tr.docChanged) return false;
        let tr = res.tr.setMeta(BlockSelectionKey, { range: res.newRange });
        if (res.newRange) {
          let anchorPos = -1;
          tr.doc.forEach((node, offset) => {
            if (anchorPos < 0 && node.attrs[BLOCK_ID] === res.newRange!.anchor) anchorPos = offset;
          });
          if (anchorPos >= 0) {
            tr = tr.setSelection(TextSelection.near(tr.doc.resolve(anchorPos + 1)));
          }
        }
        editor.view.dispatch(tr);
        editor.view.focus();
        return true;
      }),
    };
  },
});

/**
 * 把选区的头挪到相邻的块。
 *
 * 必须在**整个根层序列**上走，而不是在当前选区里走 —— 选区只包含已选中的块，
 * 在它上面取相邻永远是 undefined，选段就永远长不大。
 * 头越过锚点时锚点不动、区间自动反向，所以往外扩和往回缩是同一段代码。
 */
export function extendHead(
  editor: { state: EditorState; view: { dispatch: (tr: Transaction) => void } },
  range: BlockRange,
  delta: -1 | 1,
): boolean {
  const roots = rootBlockIds(editor.state.doc);
  const headIdx = roots.indexOf(range.head);
  if (headIdx < 0) return false;
  const next = roots[headIdx + delta];
  if (!next) return true; // 到头了：仍然吞掉，别让文本光标跑出去
  editor.view.dispatch(setBlockSelection(editor.state, { anchor: range.anchor, head: next }));
  return true;
}

/** 有块选区时，⌥↑/⌥↓ 移动整段；没有时返回 false 让单块移动接手 */
export function moveRun(
  editor: { state: EditorState; view: { dispatch: (tr: Transaction) => void; focus: () => void } },
  range: BlockRange,
  delta: -1 | 1,
): boolean {
  const ids = rangeIds(editor.state.doc, range);
  const result = moveBlocksBy(editor.state, ids, delta);
  if (!result || !result.tr.docChanged) return false;
  // 光标跟着整段走：moveBlocksBy 只搬节点不动选区，留着旧位置的文本光标
  // 会让下一次打字落进上面那个块里 —— 屏幕上看着还在选中，字却写到了别处。
  const tr = result.tr.setSelection(
    TextSelection.near(result.tr.doc.resolve(result.newPos + 1)),
  );
  editor.view.dispatch(tr);
  editor.view.focus();
  return true;
}

/**
 * 设置（或清除）块选区。
 *
 * 同时把文本光标放到选区第一块的开头。这一步不是为了编辑，是为了让浏览器
 * 的 DOM 选区有一个确定的位置 —— 否则点完把手调 view.focus() 时，浏览器
 * 会随手把选区挪到某个位置，触发一次 selectionSet 事务，选区当场被自己的
 * 「选中即离开」规则清掉。
 */
export function setBlockSelection(state: EditorState, range: BlockRange | null): Transaction {
  const tr = state.tr.setMeta(BlockSelectionKey, { range });
  if (!range) return tr;
  const ids = rangeIds(state.doc, range);
  const firstId = ids[0];
  if (!firstId) return tr;
  let pos = -1;
  state.doc.forEach((node, offset) => {
    if (pos < 0 && node.attrs[BLOCK_ID] === firstId) pos = offset;
  });
  if (pos < 0) return tr;
  const node = state.doc.nodeAt(pos);
  if (!node) return tr;
  return tr.setSelection(TextSelection.near(state.doc.resolve(pos + 1)));
}

export function clearSelection(state: EditorState): Transaction {
  return setBlockSelection(state, null);
}

/** 删除后把光标放到文档第一个可编辑位置 */
function cursorAtStart(tr: Transaction): Selection {
  const first = tr.doc.firstChild;
  if (!first) return tr.selection;
  const pos = first.isTextblock ? 1 : Math.min(1, first.nodeSize - 1);
  return TextSelection.near(tr.doc.resolve(pos));
}

/**
 * 选区的状态机与装饰。
 *
 * 单独导出是为了能在 Node 里测：Extension 的 addProseMirrorPlugins 需要
 * 一个 Editor 实例，而这里真正要验证的是「什么时候退出选区」—
 * 那是一条纯状态转换，不该为了测它去搭浏览器环境。
 */
export function blockSelectionPlugin(): Plugin<BlockSelectionValue> {
  return new Plugin<BlockSelectionValue>({
    key: BlockSelectionKey,

    state: {
      init: () => ({ range: null }),

      apply(tr, value) {
        const meta = tr.getMeta(BlockSelectionKey) as BlockSelectionValue | undefined;
        if (meta) return meta;
        // 文本层的选区一动（点正文、打字、方向键）就退出块选区模式。
        // 这是有意的单向规则：块选区只在把手那里进入，别处任何操作都算离开。
        //
        // 但要排除远端事务：y-tiptap 每次应用远端更新都会 restoreRelativeSelection
        // 并调用 setSelection，若不加这个判断，协作者在文档任何地方打一个字，
        // 本地的块选区就没了。
        if (tr.selectionSet && !isRemoteChange(tr)) return { range: null };
        // 文档变了：锚点或头已被删掉时自动退出，别留一个指向不存在块的选区
        if (tr.docChanged && value.range && rangeIds(tr.doc, value.range).length === 0) {
          return { range: null };
        }
        return value;
      },
    },

    props: {
      decorations(state) {
        return buildDecorations(state);
      },
    },
  });
}

/** 给选中的根层块挂 class，CSS 负责画选中底色 */
function buildDecorations(state: EditorState): DecorationSet {
  const range = BlockSelectionKey.getState(state)?.range ?? null;
  if (!range) return DecorationSet.empty;
  const ids = new Set(rangeIds(state.doc, range));
  if (ids.size === 0) return DecorationSet.empty;

  const decos: Decoration[] = [];
  state.doc.forEach((node, offset) => {
    const id = node.attrs[BLOCK_ID] as string | null;
    if (id && ids.has(id)) {
      decos.push(
        Decoration.node(offset, offset + node.nodeSize, {
          class: "is-block-selected",
          "data-block-selected": "true",
        }),
      );
    }
  });
  return DecorationSet.create(state.doc, decos);
}
