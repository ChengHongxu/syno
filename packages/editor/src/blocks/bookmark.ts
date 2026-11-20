/**
 * Bookmark：网页书签卡片原子块。
 *
 * 属性：url, title, description, favicon, image。
 * 严禁静态导入 `@syno/blocks` 运行时值。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export interface BookmarkNodeAttrs {
  url: string;
  title: string;
  description: string;
  favicon: string;
  image: string;
}

export interface BookmarkOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    bookmark: {
      /** 插入网页书签卡片块 */
      insertBookmark: (attrs?: Partial<BookmarkNodeAttrs>) => ReturnType;
    };
  }
}

export const Bookmark = Node.create<BookmarkOptions>({
  name: "bookmark",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      url: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-url") ?? "",
        renderHTML: (attrs) => ({
          "data-url": typeof attrs["url"] === "string" ? attrs["url"] : "",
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
      description: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-description") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["description"] === "string" && attrs["description"]
            ? { "data-description": attrs["description"] }
            : {},
      },
      favicon: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-favicon") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["favicon"] === "string" && attrs["favicon"]
            ? { "data-favicon": attrs["favicon"] }
            : {},
      },
      image: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-image") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["image"] === "string" && attrs["image"]
            ? { "data-image": attrs["image"] }
            : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="bookmark"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "bookmark",
        class: "syno-bookmark-block",
      }),
    ];
  },

  addCommands() {
    return {
      insertBookmark:
        (attrs = {}) =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: {
              url: typeof attrs.url === "string" ? attrs.url : "",
              title: typeof attrs.title === "string" ? attrs.title : "",
              description: typeof attrs.description === "string" ? attrs.description : "",
              favicon: typeof attrs.favicon === "string" ? attrs.favicon : "",
              image: typeof attrs.image === "string" ? attrs.image : "",
            },
          }),
    };
  },
});
