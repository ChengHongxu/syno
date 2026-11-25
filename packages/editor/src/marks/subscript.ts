/**
 * SubscriptMark：行内下标 Mark（`<sub>`）。
 *
 * - Mark 名称 `"subscript"`，与 `"superscript"` 互斥。
 * - 支持 `<sub>` 与 `style="vertical-align: sub"` 解析（兼容 Word / Google Docs / 外部 HTML）。
 * - 严禁静态导入 `@syno/blocks` 运行时值。
 */
import { Mark, mergeAttributes } from "@tiptap/core";

export interface SubscriptMarkOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    subscript: {
      /** 设置下标 */
      setSubscript: () => ReturnType;
      /** 切换下标 */
      toggleSubscript: () => ReturnType;
      /** 取消下标 */
      unsetSubscript: () => ReturnType;
    };
  }
}

export const SubscriptMark = Mark.create<SubscriptMarkOptions>({
  name: "subscript",
  excludes: "superscript",

  addOptions() {
    return { HTMLAttributes: {} };
  },

  parseHTML() {
    return [
      { tag: "sub" },
      { style: "vertical-align=sub" },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ["sub", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0];
  },

  addCommands() {
    return {
      setSubscript:
        () =>
        ({ commands }) =>
          commands.setMark(this.name),
      toggleSubscript:
        () =>
        ({ commands }) =>
          commands.toggleMark(this.name),
      unsetSubscript:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
    };
  },
});
