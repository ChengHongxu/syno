import { Extension } from "@tiptap/core";
import { moveBlockBy, topLevelBlockIdAt } from "@syno/editor";
import { BlockSelectionKey, setBlockSelection } from "./BlockSelection.ts";

/**
 * 块移动快捷键：⌥↑ / ⌥↓ 把光标所在块上移/下移一格。
 *
 * 走的是和拖拽把手完全相同的事务（moveBlockBy），所以块 ID 一样保留，
 * 撤销也只是一步。⌥ 组合键避开了列表的 ⇧Tab 缩进语义。
 *
 * 另外接管 Esc 的第一段（06 / GAP.md H-08）：没有块选区时，第一次 Esc
 * 选中光标所在块；第二次由 BlockSelection 的 Esc 清除选中。
 * 本扩展 priority 默认 100，低于 BlockSelection（1000），所以有选区时
 * 它的 Esc 先命中并返回 true，这里根本收不到事件。
 */
export const BlockShortcut = Extension.create({
  name: "blockShortcut",

  addKeyboardShortcuts() {
    const move = (delta: -1 | 1) => () => {
      const { state, view } = this.editor;
      const blockId = topLevelBlockIdAt(state.doc, state.selection.from);
      if (!blockId) return false;
      const result = moveBlockBy(state, blockId, delta);
      if (!result) return false;

      view.dispatch(result.tr);
      // 光标落回块内，用户能继续打字而不必重新点击
      view.focus();
      return true;
    };

    return {
      "Alt-ArrowUp": move(-1),
      "Alt-ArrowDown": move(1),

      // 06：第一次 Esc 选中当前块，第二次取消选中。
      // 只在编辑器有焦点且光标落在某个根层块里时接管，其余情况交回默认行为。
      Escape: () => {
        const { state, view } = this.editor;
        if (!view.hasFocus()) return false;
        if (BlockSelectionKey.getState(state)?.range) return false;
        const blockId = topLevelBlockIdAt(state.doc, state.selection.from);
        if (!blockId) return false;
        view.dispatch(setBlockSelection(state, { anchor: blockId, head: blockId }));
        return true;
      },
    };
  },
});
