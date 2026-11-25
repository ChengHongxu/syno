/**
 * SuperscriptMark：行内上标 Mark（`<sup>`）。
 *
 * - Mark 名称 `"superscript"`，与 `"subscript"` 互斥。
 * - 支持 `<sup>` 与 `style="vertical-align: super"` 解析（兼容 Word / Google Docs / 外部 HTML）。
 * - 严禁静态导入 `@syno/blocks` 运行时值。
 */
import { Mark, mergeAttributes } from "@tiptap/core";

export interface SuperscriptMarkOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    superscript: {
      /** 设置上标 */
      setSuperscript: () => ReturnType;
      /** 切换上标 */
      toggleSuperscript: () => ReturnType;
      /** 取消上标 */
      unsetSuperscript: () => ReturnType;
    };
  }
}

export const SuperscriptMark = Mark.create<SuperscriptMarkOptions>({
  name: "superscript",
  excludes: "subscript",

  addOptions() {
    return { HTMLAttributes: {} };
  },

  parseHTML() {
    return [
      { tag: "sup" },
      { style: "vertical-align=super" },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ["sup", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0];
  },

  addCommands() {
    return {
      setSuperscript:
        () =>
        ({ commands }) =>
          commands.setMark(this.name),
      toggleSuperscript:
        () =>
        ({ commands }) =>
          commands.toggleMark(this.name),
      unsetSuperscript:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
    };
  },
});
