/**
 * Subpage：文档内嵌子页面快捷卡片原子块。
 *
 * 属性：nodeId, title, icon。
 * 严禁静态导入 `@syno/blocks` 运行时值。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export interface SubpageNodeAttrs {
  nodeId: string;
  title: string;
  icon: string;
}

export interface SubpageOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    subpage: {
      /** 插入子页面卡片块 */
      insertSubpage: (attrs?: Partial<SubpageNodeAttrs>) => ReturnType;
    };
  }
}

export const Subpage = Node.create<SubpageOptions>({
  name: "subpage",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      nodeId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-node-id") ?? "",
        renderHTML: (attrs) => ({
          "data-node-id": typeof attrs["nodeId"] === "string" ? attrs["nodeId"] : "",
        }),
      },
      title: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-title") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["title"] === "string" && attrs["title"]
            ? { "data-title": attrs["title"] }
            : {},
      },
      icon: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-icon") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["icon"] === "string" && attrs["icon"]
            ? { "data-icon": attrs["icon"] }
            : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="subpage"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "subpage",
        class: "syno-subpage-block",
      }),
    ];
  },

  addCommands() {
    return {
      insertSubpage:
        (attrs = {}) =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: {
              nodeId: typeof attrs.nodeId === "string" ? attrs.nodeId : "",
              title: typeof attrs.title === "string" ? attrs.title : "",
              icon: typeof attrs.icon === "string" ? attrs.icon : "",
            },
          }),
    };
  },
});
