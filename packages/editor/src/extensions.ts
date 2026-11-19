/**
 * 编辑器 schema 的唯一来源。
 *
 * 一个约束：客户端编辑器、服务端 Yjs 校验、Markdown 编解码必须用同一套
 * extensions。任何一处单独拼装 extension 列表，都会让 schema 悄悄分叉，
 * 最后表现为「本地能打开、服务端解析失败」这类最难查的问题。
 */
import { Extension, mergeAttributes, type Extensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { ImeGuard } from "./ime-guard.js";
import { BlockIdAssigner } from "./block-id-plugin.js";
import Image from "@tiptap/extension-image";
import { TableKit } from "@tiptap/extension-table";
import { Callout } from "./blocks/callout.js";
import { Toggle } from "./blocks/toggle.js";
import { EmbedBlock } from "./blocks/embed-block.js";
import { Clipboard } from "./clipboard.js";
import { ImageFallback } from "./image-fallback.js";

/** 块节点的溯源属性。它们不是排版信息，是审计信息。 */
export const BLOCK_ID = "blockId";
export const BLOCK_AUTHOR = "author";
export const BLOCK_LAST_EDIT = "lastEdit";
export const BLOCK_PROPS = "props";

/**
 * 给所有块节点挂上稳定身份与作者。
 *
 * - blockId：应用层 ULID。ProseMirror 自己的位置会变，块 ID 不变，
 *   这是 diff、回滚、块引用、Agent 定点改写的锚点。
 * - author：principal id（ULID）。空值表示沿用上一版。
 *   谁是 Agent 不写在这里 —— 前缀判断永远是假，痕迹由 AuthorTrace 插件画。
 * - props：领域属性（如 callout 的 tone、表格的列宽）。保留在 PM 节点上，
 *   以免每次编辑都丢掉服务端写入的元数据。
 */
export const BlockIdentity = Extension.create({
  name: "blockIdentity",

  addGlobalAttributes() {
    return [
      {
        types: [
          "paragraph",
          "heading",
          "blockquote",
          "codeBlock",
          "horizontalRule",
          "bulletList",
          "orderedList",
          "listItem",
          "taskList",
          "taskItem",
          "callout",
          "toggle",
          "embedBlock",
          "image",
          "table",
          "tableRow",
          "tableCell",
          "tableHeader",
        ],
        attributes: {
          [BLOCK_ID]: {
            default: null,
            parseHTML: (el) => el.getAttribute("data-block-id"),
            renderHTML: (attrs) =>
              attrs[BLOCK_ID] ? { "data-block-id": attrs[BLOCK_ID] as string } : {},
            keepOnSplit: false,
          },
          [BLOCK_AUTHOR]: {
            default: null,
            parseHTML: (el) => el.getAttribute("data-author"),
            renderHTML: (attrs) => {
              const who = attrs[BLOCK_AUTHOR] as string | undefined;
              // 只输出 data-author。Agent 与否要查主体表才知道，
              // 前缀判断永远是假（author 存的是 ULID），痕迹由 AuthorTrace 插件画。
              return who ? { "data-author": who } : {};
            },
            keepOnSplit: false,
          },
          [BLOCK_LAST_EDIT]: {
            default: null,
            parseHTML: (el) => el.getAttribute("data-last-edit"),
            renderHTML: (attrs) => {
              const who = attrs[BLOCK_LAST_EDIT] as string | undefined;
              return who ? { "data-last-edit": who } : {};
            },
            keepOnSplit: false,
          },
          [BLOCK_PROPS]: {
            default: null,
            parseHTML: () => null,
            renderHTML: () => ({}),
            keepOnSplit: false,
          },
        },
      },
    ];
  },
});

/**
 * 当前编辑器支持的块类型。
 * StarterKit 自带段落、标题、列表、引用、代码块、分隔线；任务列表单独加。
 * 表格、callout、图片在 M1 后半段按需追加到这个数组里，别在别处另拼。
 */
export function synoExtensions(): Extensions {
  return [
    StarterKit,
    TaskList,
    TaskItem.configure({ nested: true }),
    // 图片只收 URL：base64 会让一节正文膨胀成几 MB，
    // 而块树要整体进 JSONB 与 Yjs 增量，代价不可接受。
    // 属性仍是 src/alt/title（Yjs 与 Markdown 只看这几个），
    // 只在渲染时补 lazy / async —— 长文档往下翻，不进视口的图不下载
    Image.extend({
      renderHTML({ HTMLAttributes }) {
        return [
          "img",
          mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
            loading: "lazy",
            decoding: "async",
          }),
        ];
      },
    }).configure({ inline: false, allowBase64: false }),
    TableKit.configure({ table: { resizable: true } }),
    Callout,
    Toggle,
    EmbedBlock,
    BlockIdentity,
    BlockIdAssigner,
    ImeGuard,
    Clipboard,
    // 只加 DOM 标记，不动 schema —— 服务端校验用同一份列表，多一个
    // 「会给节点加属性」的扩展会让两端解析结果不一致
    ImageFallback,
  ];
}

/** 需要携带块身份的节点类型名，编解码与拖拽都依赖这一份名单。 */
export const BLOCK_NODE_TYPES = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "horizontalRule",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "callout",
  "toggle",
  "embedBlock",
  "image",
  // 表格结构节点也要带身份：否则 docToTree 递归到 tableRow 就断链，
  // 块的子树会整片丢失，而外层看起来一切正常
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
]);
