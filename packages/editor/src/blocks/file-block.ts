/**
 * FileBlock：文件附件原子块。
 *
 * 属性：fileId, name, size (number), mimeType, caption。
 * 严禁静态导入 `@syno/blocks` 运行时值。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export interface FileBlockNodeAttrs {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  caption: string;
}

export interface FileBlockOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    fileBlock: {
      /** 插入文件附件块 */
      insertFileBlock: (attrs?: Partial<FileBlockNodeAttrs>) => ReturnType;
    };
  }
}

export const FileBlock = Node.create<FileBlockOptions>({
  name: "fileBlock",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      fileId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-file-id") ?? "",
        renderHTML: (attrs) => ({
          "data-file-id": typeof attrs["fileId"] === "string" ? attrs["fileId"] : "",
        }),
      },
      name: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-name") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["name"] === "string" && attrs["name"]
            ? { "data-name": attrs["name"] }
            : {},
      },
      size: {
        default: 0,
        parseHTML: (el) => {
          const n = Number(el.getAttribute("data-size") ?? 0);
          return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
        },
        renderHTML: (attrs) => {
          const n = Number(attrs["size"] ?? 0);
          return Number.isFinite(n) && n > 0 ? { "data-size": String(Math.floor(n)) } : {};
        },
      },
      mimeType: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-mime-type") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["mimeType"] === "string" && attrs["mimeType"]
            ? { "data-mime-type": attrs["mimeType"] }
            : {},
      },
      caption: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-caption") ?? "",
        renderHTML: (attrs) =>
          typeof attrs["caption"] === "string" && attrs["caption"]
            ? { "data-caption": attrs["caption"] }
            : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="file-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "file-block",
        class: "syno-file-block",
      }),
    ];
  },

  addCommands() {
    return {
      insertFileBlock:
        (attrs = {}) =>
        ({ commands }) => {
          const rawSize = Number(attrs.size ?? 0);
          const size = Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : 0;
          return commands.insertContent({
            type: this.name,
            attrs: {
              fileId: typeof attrs.fileId === "string" ? attrs.fileId : "",
              name: typeof attrs.name === "string" ? attrs.name : "",
              size,
              mimeType: typeof attrs.mimeType === "string" ? attrs.mimeType : "",
              caption: typeof attrs.caption === "string" ? attrs.caption : "",
            },
          });
        },
    };
  },
});
