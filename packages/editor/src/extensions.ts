/**
 * 编辑器 schema 的唯一来源。
 *
 * 一个约束：客户端编辑器、服务端 Yjs 校验、Markdown 编解码必须用同一套
 * extensions。任何一处单独拼装 extension 列表，都会让 schema 悄悄分叉，
 * 最后表现为「本地能打开、服务端解析失败」这类最难查的问题。
 */
import { Extension, Mark, mergeAttributes, type Extensions } from "@tiptap/core";
import StarterKit, { type StarterKitOptions } from "@tiptap/starter-kit";
import { Color, TextStyle } from "@tiptap/extension-text-style";
import Highlight from "@tiptap/extension-highlight";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Image from "@tiptap/extension-image";
import { TableCell, TableHeader, TableKit } from "@tiptap/extension-table";
import { ImeGuard } from "./ime-guard.js";
import { BlockIdAssigner } from "./block-id-plugin.js";
import { Callout } from "./blocks/callout.js";
import { Toggle, ToggleTitle } from "./blocks/toggle.js";
import { Column, ColumnList } from "./blocks/columns.js";
import { MathBlock, InlineMath } from "./blocks/math.js";
import { SynoMention } from "./blocks/mention.js";
import { Bookmark } from "./blocks/bookmark.js";
import { FileBlock } from "./blocks/file-block.js";
import { Subpage } from "./blocks/subpage.js";
import { EmbedBlock } from "./blocks/embed-block.js";
import { TocBlock } from "./blocks/toc.js";
import { InlineDatabase } from "./blocks/inline-database.js";
import { CodeBlock, lowlight } from "./blocks/code-block.js";
import { CommentMark } from "./marks/comment.js";
import { SubscriptMark } from "./marks/subscript.js";
import { SuperscriptMark } from "./marks/superscript.js";
import { Clipboard, type ClipboardOptions } from "./clipboard-extension.js";
import { ImageFallback } from "./image-fallback.js";
import { defaultBlockRegistry } from "./block-registry.js";

/** Yjs 协作快照固定 fragment 名（与服务端 yjs_snapshots.fragment 一致；放此处避免前端仅引 FRAGMENT 时拖入 ydoc/codec/zod） */
export const FRAGMENT = "content";

/** 块节点的溯源属性。它们不是排版信息，是审计信息。 */
export const BLOCK_ID = "blockId";
export const BLOCK_AUTHOR = "author";
export const BLOCK_LAST_EDIT = "lastEdit";
export const BLOCK_PROPS = "props";
export const BLOCK_PROVENANCE = "provenance";

/** 图片对齐方式枚举（供 N2-B 图片块 NodeView 复用） */
export const IMAGE_ALIGNS = ["left", "center", "right"] as const;
export type ImageAlign = (typeof IMAGE_ALIGNS)[number];

/**
 * 统一的 Link 配置：
 * - 编辑态关闭点击直接跳转，交由上层 handleClick 决定；
 * - 仅对显式协议（`https://`、`http://`、`mailto:`）或 `www.` 自动建链，
 *   避免 `Editor.md`、`README.md`、`main.py`、`run.sh` 等文件名被 ccTLD 误判成链接。
 */
export const SYNO_LINK_OPTIONS: NonNullable<Exclude<StarterKitOptions["link"], false>> = {
  openOnClick: false,
  autolink: true,
  shouldAutoLink: (url: string): boolean => /^(?:https?:\/\/\S|mailto:\S|www\.\S)/i.test(url.trim()),
};

function extractStarterKitMark(name: "bold" | "italic" | "strike"): Mark {
  const addExtensions = StarterKit.config.addExtensions;
  const list = addExtensions?.call({ options: {} } as never) ?? [];
  const found = list.find((ext) => ext.name === name);
  if (!found) {
    throw new Error(`StarterKit 中缺少扩展: ${name}`);
  }
  return found as Mark;
}

/**
 * 禁用内置 Markdown markPasteRule，保留 addInputRules() 与快捷键：
 * 纯文本 Markdown 粘贴统一走 ClipboardExtension → markdown.ts，
 * 避免外部已渲染 HTML 中原本转义过的字面 `*literal*` / `**bold**` / `~~strike~~` 在粘贴时被二次改写。
 */
export const SynoBold = extractStarterKitMark("bold").extend({
  addPasteRules() {
    return [];
  },
});

export const SynoItalic = extractStarterKitMark("italic").extend({
  addPasteRules() {
    return [];
  },
});

export const SynoStrike = extractStarterKitMark("strike").extend({
  addPasteRules() {
    return [];
  },
});

function isSafeImageHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const compact = trimmed.replace(/[\u0000- \u007f]+/g, "");
  if (!compact) return false;
  if (/^(?:https?:\/\/|mailto:)/i.test(compact)) return true;
  if (compact.startsWith("#")) return true;
  if (compact.startsWith("/") && !compact.startsWith("//")) return true;
  if (compact.startsWith("//")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(compact)) return false;
  return true;
}

/**
 * 扩展图片节点：
 * - 仍禁用 base64（防止块树 JSONB 与 Yjs 膨胀），渲染时附加 lazy / async。
 * - `width`：`number | null`（默认 `null`）。约定存容器宽度百分比 `20`–`100`
 *   （如 `50` 表示 `50%`，`100` 表示撑满正文宽；`null` 表示自然/默认宽度）。
 *   若外部传入 > 100 的数值则按 px 渲染兜底。
 * - `align`：`"left" | "center" | "right"`（默认 `"center"`）。
 * - `caption`：`string | null`（默认 `null`，图注文字）。
 * - `href`：`string | null`（默认 `null`，图片外层包裹链接目标，渲染为 `data-href`）。
 * - `title`：`string | null`（默认 `null`，图片或外层链接的 title 提示）。
 */
export const SynoImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      href: {
        default: null,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-href") || el.closest("a")?.getAttribute("href") || null;
          const trimmed = raw?.trim() ?? "";
          return trimmed && isSafeImageHref(trimmed) ? trimmed : null;
        },
        renderHTML: (attrs) => {
          const href = typeof attrs["href"] === "string" ? attrs["href"].trim() : "";
          return href && isSafeImageHref(href) ? { "data-href": href } : {};
        },
      },
      title: {
        default: null,
        parseHTML: (el) => {
          const raw = el.getAttribute("title") || el.closest("a")?.getAttribute("title") || null;
          return raw && raw.length > 0 ? raw : null;
        },
        renderHTML: (attrs) =>
          typeof attrs["title"] === "string" && attrs["title"].length > 0
            ? { title: attrs["title"] }
            : {},
      },
      width: {
        default: null,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-width") ?? el.getAttribute("width");
          if (raw === null || raw === "") return null;
          const n = Number(raw);
          return Number.isFinite(n) && n > 0 ? n : null;
        },
        renderHTML: (attrs) => {
          const w = attrs["width"];
          if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) return {};
          const cssWidth = w <= 100 ? `${w}%` : `${w}px`;
          return { "data-width": String(w), style: `width: ${cssWidth}` };
        },
      },
      align: {
        default: "center" satisfies ImageAlign,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-align");
          return (IMAGE_ALIGNS as readonly string[]).includes(raw ?? "") ? raw : "center";
        },
        renderHTML: (attrs) => ({
          "data-align": (IMAGE_ALIGNS as readonly string[]).includes(String(attrs["align"] ?? ""))
            ? attrs["align"]
            : "center",
        }),
      },
      caption: {
        default: null,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-caption");
          return raw && raw.length > 0 ? raw : null;
        },
        renderHTML: (attrs) =>
          typeof attrs["caption"] === "string" && attrs["caption"].length > 0
            ? { "data-caption": attrs["caption"] }
            : {},
      },
    };
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "img",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        loading: "lazy",
        decoding: "async",
      }),
    ];
  },
}).configure({ inline: false, allowBase64: false });

const SAFE_CELL_BG_RE =
  /^(?:var\(--[a-zA-Z0-9_-]+\)|#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s/]+\)|transparent)$/;

const tableCellBackgroundColorAttr = {
  default: null as string | null,
  parseHTML: (el: HTMLElement): string | null => {
    const raw = (el.getAttribute("data-bg-color") || el.style.backgroundColor || "").trim();
    return raw && SAFE_CELL_BG_RE.test(raw) ? raw : null;
  },
  renderHTML: (attrs: Record<string, unknown>): Record<string, string> => {
    const bg =
      typeof attrs["backgroundColor"] === "string" &&
      SAFE_CELL_BG_RE.test(attrs["backgroundColor"].trim())
        ? attrs["backgroundColor"].trim()
        : null;
    return bg ? { "data-bg-color": bg, style: `background-color: ${bg};` } : {};
  },
};

/**
 * 扩展表格数据单元格：保留内置 colspan / rowspan / colwidth / align，
 * 新增经过白名单校验的 `backgroundColor` 属性（与 `text-align` 通过 mergeAttributes 合并到 style）。
 */
export const SynoTableCell = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      backgroundColor: tableCellBackgroundColorAttr,
    };
  },
});

/**
 * 扩展表格表头单元格：保留内置 colspan / rowspan / colwidth / align，
 * 新增经过白名单校验的 `backgroundColor` 属性（与 `text-align` 通过 mergeAttributes 合并到 style）。
 */
export const SynoTableHeader = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      backgroundColor: tableCellBackgroundColorAttr,
    };
  },
});

/** 安全判断选区是否为 ProseMirror 表格单元格选区（CellSelection） */
export function isCellSelection(selection: unknown): boolean {
  return (
    selection !== null &&
    typeof selection === "object" &&
    "$anchorCell" in selection &&
    "$headCell" in selection
  );
}

/**
 * 给所有块节点挂上稳定身份与作者。
 *
 * - blockId：应用层 ULID。ProseMirror 自己的位置会变，块 ID 不变，
 *   这是 diff、回滚、块引用、Agent 定点改写的锚点。
 * - author：principal id（ULID）。空值表示沿用上一版。
 *   谁是 Agent 不写在这里 —— 前缀判断永远是假，痕迹由 AuthorTrace 插件画。
 * - props：领域属性（如 callout 的 tone、表格的列宽）。保留在 PM 节点上，
 *   以免每次编辑都丢掉服务端写入的元数据。
 *
 * 注意：`toggleTitle` 不在此列——它是 `toggle` 内部结构子槽，不是独立块，
 * 不分配独立 blockId，落库时折叠回 `toggle.props.summary`。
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
          "columnList",
          "column",
          "mathBlock",
          "bookmark",
          "fileBlock",
          "subpage",
          "embedBlock",
          "toc",
          "inlineDatabase",
          "image",
          "table",
          "tableRow",
          "tableCell",
          "tableHeader",
          ...defaultBlockRegistry.identityTypes(),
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
          [BLOCK_PROVENANCE]: {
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

export interface SynoExtensionsOptions {
  /** 协作编辑模式：禁用 StarterKit 本地 UndoRedo，由 Yjs yUndoPlugin 独占撤销栈 */
  collaborative?: boolean;
  /** 剪贴板粘贴扩展配置（如 Markdown 自动粘贴后的回退提示回调） */
  clipboard?: ClipboardOptions;
}

/**
 * 统一的 StarterKit 配置，供 `synoExtensions()` 与前端编辑器复用，
 * 避免重复注册 `codeBlock` / `bold` / `italic` / `strike` / `link`。
 */
export function synoStarterKitOptions(
  options: Pick<SynoExtensionsOptions, "collaborative"> = {},
): Partial<StarterKitOptions> {
  return {
    codeBlock: false,
    italic: false,
    bold: false,
    strike: false,
    link: SYNO_LINK_OPTIONS,
    ...(options.collaborative ? { undoRedo: false } : {}),
  };
}

/**
 * 当前编辑器支持的块与行内标记集合。
 * StarterKit v3 自带段落、标题、列表、引用、分隔线、underline、link；
 * 代码块替换为带 lowlight 高亮与 wrap 属性的 CodeBlock；
 * bold/italic/strike 替换为关闭 markPasteRule 的 SynoBold/SynoItalic/SynoStrike；
 * 额外挂载 TextStyle、Color、Highlight（multicolor）、Subscript、Superscript 与自定义块节点。
 */
export function synoExtensions(options: SynoExtensionsOptions = {}): Extensions {
  return [
    StarterKit.configure(synoStarterKitOptions(options)),
    SynoBold,
    SynoItalic,
    SynoStrike,
    CodeBlock.configure({ lowlight, defaultLanguage: null }),
    TextStyle,
    Color,
    Highlight.configure({ multicolor: true }),
    SubscriptMark,
    SuperscriptMark,
    TaskList,
    TaskItem.configure({ nested: true }),
    SynoImage,
    TableKit.configure({ table: { resizable: true }, tableCell: false, tableHeader: false }),
    SynoTableCell,
    SynoTableHeader,
    Callout,
    ToggleTitle,
    Toggle,
    Column,
    ColumnList,
    MathBlock,
    InlineMath,
    SynoMention,
    Bookmark,
    FileBlock,
    Subpage,
    CommentMark,
    EmbedBlock,
    TocBlock,
    InlineDatabase,
    ...defaultBlockRegistry.extensions(),
    BlockIdentity,
    BlockIdAssigner,
    ImeGuard,
    options.clipboard ? Clipboard.configure(options.clipboard) : Clipboard,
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
  "columnList",
  "column",
  "mathBlock",
  "bookmark",
  "fileBlock",
  "subpage",
  "embedBlock",
  "toc",
  "inlineDatabase",
  "image",
  // 表格结构节点也要带身份：否则 docToTree 递归到 tableRow 就断链，
  // 块的子树会整片丢失，而外层看起来一切正常
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
  ...defaultBlockRegistry.identityTypes(),
]);

defaultBlockRegistry.subscribe((type, desc) => {
  if (desc && desc.hasBlockIdentity !== false) {
    BLOCK_NODE_TYPES.add(type);
  } else {
    BLOCK_NODE_TYPES.delete(type);
  }
});
