import { Extension } from "@tiptap/core";
import { moveBlockBy, topLevelBlockIdAt } from "@syno/editor";

/**
 * 块移动快捷键：⌥↑ / ⌥↓ 把光标所在块上移/下移一格。
 *
 * 走的是和拖拽把手完全相同的事务（moveBlockBy），所以块 ID 一样保留，
 * 撤销也只是一步。⌥ 组合键避开了列表的 ⇧Tab 缩进语义。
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
    };
  },
});
