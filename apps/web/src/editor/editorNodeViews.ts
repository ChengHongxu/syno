/**
 * 编辑器扩展与 React NodeView 组装层。
 *
 * 将 `@syno/editor` 的统一 schema 扩展挂载上前端 ReactNodeViewRenderer，
 * 并拼接作者痕迹、编辑戳、Yjs 协作绑定、文档内查找高亮与交互扩展。
 */
import { createElement, lazy, Suspense, type ComponentType } from "react";
import { NodeViewWrapper, ReactNodeViewRenderer, type Extensions, type NodeViewProps } from "@tiptap/react";
import type { SuggestionOptions } from "@tiptap/suggestion";
import StarterKit from "@tiptap/starter-kit";
import Mention from "@tiptap/extension-mention";
import type * as Y from "yjs";
import {
  AuthorTrace,
  Bookmark,
  Callout,
  CodeBlock,
  EditStamp,
  EmbedBlock,
  FileBlock,
  InlineDatabase,
  InlineMath,
  MathBlock,
  McpAppWidget,
  QueryView,
  Subpage,
  SynoImage,
  TocBlock,
  lowlight,
  normalizeCodeLanguage,
  synoExtensions,
  synoStarterKitOptions,
  type AuthorTraceOptions,
  type MarkdownPasteEvent,
} from "@syno/editor";
import { collaborationField } from "./collab-field.ts";
import { FindReplace } from "./find-replace.ts";
import { SlashMenu } from "./slash/SlashMenu.ts";
import { NodeLink } from "./nodelink/NodeLink.tsx";
import { InlinePlaceholder } from "./extensions/InlinePlaceholder.ts";
import { BlockSelection } from "./blocks/BlockSelection.ts";
import { BlockShortcut } from "./blocks/BlockShortcut.ts";
import { CalloutView } from "./blocks/CalloutView.tsx";
import { CodeBlockView } from "./blocks/CodeBlockView.tsx";
import { ImageBlockView } from "./blocks/ImageBlockView.tsx";
import { TocBlockView } from "./blocks/TocBlockView.tsx";
import { InlineDatabaseView } from "./blocks/InlineDatabaseView.tsx";

function lazyAtomicView(load: () => Promise<{ default: ComponentType<NodeViewProps> }>, as: "span" | "div" = "div") {
  const View = lazy(load);
  const fallback = createElement(NodeViewWrapper, { as, "aria-busy": true, contentEditable: false });
  return function AtomicView(props: NodeViewProps) {
    return createElement(Suspense, { fallback }, createElement(View, props));
  };
}

const EmbedBlockView = lazyAtomicView(() => import("./nodelink/EmbedBlockView.tsx").then(({ EmbedBlockView }) => ({ default: EmbedBlockView })));
const MathBlockView = lazyAtomicView(() => import("./blocks/MathBlockView.tsx").then(({ MathBlockView }) => ({ default: MathBlockView })));
const InlineMathView = lazyAtomicView(() => import("./blocks/MathBlockView.tsx").then(({ InlineMathView }) => ({ default: InlineMathView })), "span");
const BookmarkBlockView = lazyAtomicView(() => import("./blocks/BookmarkBlockView.tsx").then(({ BookmarkBlockView }) => ({ default: BookmarkBlockView })));
const FileBlockView = lazyAtomicView(() => import("./blocks/FileBlockView.tsx").then(({ FileBlockView }) => ({ default: FileBlockView })));
const SubpageBlockView = lazyAtomicView(() => import("./blocks/SubpageBlockView.tsx").then(({ SubpageBlockView }) => ({ default: SubpageBlockView })));

const LazyQueryViewBlock = lazy(() => import("./blocks/QueryViewBlockView.tsx"));
const LazyMcpAppWidgetBlock = lazy(() => import("./blocks/McpAppWidgetView.tsx"));

function QueryViewLazyHost(props: NodeViewProps) {
  return createElement(
    NodeViewWrapper,
    {
      as: "div",
      style: { margin: "12px 0", width: "100%", minWidth: 0, userSelect: "none" },
      "data-type": "query-view",
      "data-testid": "query-view-block",
      contentEditable: false,
    },
    createElement(
      Suspense,
      { fallback: createElement("div", { style: { height: 88 }, "aria-busy": true }) },
      createElement(LazyQueryViewBlock, props),
    ),
  );
}

function McpAppWidgetLazyHost(props: NodeViewProps) {
  return createElement(
    NodeViewWrapper,
    {
      as: "div",
      style: { margin: "12px 0", width: "100%", minWidth: 0, userSelect: "none" },
      "data-type": "mcp-app-widget",
      "data-testid": "mcp-app-widget-block",
      contentEditable: false,
    },
    createElement(
      Suspense,
      { fallback: createElement("div", { style: { height: 120 }, "aria-busy": true }) },
      createElement(LazyMcpAppWidgetBlock, props),
    ),
  );
}

export interface BuildEditorExtensionsOptions {
  ydoc: Y.Doc;
  mentionSuggestion: Partial<SuggestionOptions>;
  getTraceOptions: () => AuthorTraceOptions;
  onMarkdownPaste: (ev: MarkdownPasteEvent) => void;
}

/** 外层容器仅透传块身份与作者属性，避免与内部 NodeViewWrapper 重复挂 data-type / data-tone 等属性 */
function blockViewAttrs({ HTMLAttributes }: { HTMLAttributes: Record<string, unknown> }) {
  const out: Record<string, string> = {};
  for (const key of ["data-block-id", "data-author", "data-last-edit"]) {
    const v = HTMLAttributes[key];
    if (v !== undefined && v !== null) out[key] = String(v);
  }
  return out;
}

function stopInteractiveBlockEvent({ event }: { event: Event }) {
  const t = event.target as HTMLElement | null;
  return Boolean(t?.closest('[data-block-interactive="true"]'));
}

export function buildEditorExtensions({
  ydoc,
  mentionSuggestion,
  getTraceOptions,
  onMarkdownPaste,
}: BuildEditorExtensionsOptions): Extensions {
  return [
    ...synoExtensions({
      collaborative: true,
      clipboard: {
        onMarkdownPaste,
      },
    }).map((ext) => {
      if (ext.name === "starterKit") {
        // 统一复用 @syno/editor 的 StarterKit 配置（协作态禁用本地 UndoRedo，
        // Link 仅对显式协议/www. 自动建链，Bold/Italic/Strike 由去 pasteRule 版本接管），
        // 避免重复注册扩展触发 Duplicate extension names 警告
        return StarterKit.configure(synoStarterKitOptions({ collaborative: true }));
      }
      if (ext.name === "callout") {
        return Callout.extend({
          addNodeView() {
            return ReactNodeViewRenderer(CalloutView, { as: "div", attrs: blockViewAttrs });
          },
        });
      }
      if (ext.name === "codeBlock") {
        return CodeBlock.extend({
          addProseMirrorPlugins() {
            // Tiptap extend() 会复制父类的 addProseMirrorPlugins 导致重复挂 synoLowlight$，
            // 这里显式委托给 this.parent() 确保 keyed plugin 只注册一次
            return this.parent?.() ?? [];
          },
          addNodeView() {
            return ReactNodeViewRenderer(CodeBlockView, {
              as: "div",
              attrs: blockViewAttrs,
              // 非 Mermaid 代码块内打字时，language/wrap 与块身份属性未变则跳过 React 重渲染，
              // 由 ProseMirror 原生更新 contentDOM
              update: ({ oldNode, newNode, updateProps }) => {
                if (oldNode.type !== newNode.type) return false;
                const oldLang = String(oldNode.attrs["language"] ?? "");
                const newLang = String(newNode.attrs["language"] ?? "");
                const isMermaid =
                  normalizeCodeLanguage(oldLang) === "mermaid" ||
                  normalizeCodeLanguage(newLang) === "mermaid";
                if (
                  isMermaid ||
                  oldLang !== newLang ||
                  Boolean(oldNode.attrs["wrap"]) !== Boolean(newNode.attrs["wrap"]) ||
                  oldNode.attrs["blockId"] !== newNode.attrs["blockId"] ||
                  oldNode.attrs["author"] !== newNode.attrs["author"] ||
                  oldNode.attrs["lastEdit"] !== newNode.attrs["lastEdit"]
                ) {
                  updateProps();
                }
                return true;
              },
            });
          },
        }).configure({ lowlight, defaultLanguage: null });
      }
      if (ext.name === "image") {
        return SynoImage.extend({
          addNodeView() {
            return ReactNodeViewRenderer(ImageBlockView, { as: "div", attrs: blockViewAttrs });
          },
        });
      }
      if (ext.name === "embedBlock") {
        return EmbedBlock.extend({
          addNodeView() {
            return ReactNodeViewRenderer(EmbedBlockView, { as: "div", attrs: blockViewAttrs });
          },
        });
      }
      if (ext.name === "toc") {
        return TocBlock.extend({
          addNodeView() {
            return ReactNodeViewRenderer(TocBlockView, { as: "div", attrs: blockViewAttrs });
          },
        });
      }
      if (ext.name === "inlineDatabase") {
        return InlineDatabase.extend({
          addNodeView() {
            return ReactNodeViewRenderer(InlineDatabaseView, {
              as: "div",
              attrs: blockViewAttrs,
              stopEvent: ({ event }) => {
                const t = event.target as HTMLElement | null;
                return Boolean(t?.closest('[data-inline-db-interactive="true"]'));
              },
              ignoreMutation: () => true,
            });
          },
        });
      }
      if (ext.name === "mathBlock") {
        return MathBlock.extend({
          addNodeView() {
            return ReactNodeViewRenderer(MathBlockView, {
              as: "div",
              attrs: blockViewAttrs,
              stopEvent: stopInteractiveBlockEvent,
              ignoreMutation: () => true,
            });
          },
        });
      }
      if (ext.name === "inlineMath") {
        return InlineMath.extend({
          addNodeView() {
            return ReactNodeViewRenderer(InlineMathView, {
              as: "span",
              stopEvent: stopInteractiveBlockEvent,
              ignoreMutation: () => true,
            });
          },
        });
      }
      if (ext.name === "bookmark") {
        return Bookmark.extend({
          addNodeView() {
            return ReactNodeViewRenderer(BookmarkBlockView, {
              as: "div",
              attrs: blockViewAttrs,
              stopEvent: stopInteractiveBlockEvent,
              ignoreMutation: () => true,
            });
          },
        });
      }
      if (ext.name === "fileBlock") {
        return FileBlock.extend({
          addNodeView() {
            return ReactNodeViewRenderer(FileBlockView, {
              as: "div",
              attrs: blockViewAttrs,
              stopEvent: stopInteractiveBlockEvent,
              ignoreMutation: () => true,
            });
          },
        });
      }
      if (ext.name === "subpage") {
        return Subpage.extend({
          addNodeView() {
            return ReactNodeViewRenderer(SubpageBlockView, {
              as: "div",
              attrs: blockViewAttrs,
              stopEvent: stopInteractiveBlockEvent,
              ignoreMutation: () => true,
            });
          },
        });
      }
      if (ext.name === "queryView") {
        return QueryView.extend({
          addNodeView() {
            return ReactNodeViewRenderer(QueryViewLazyHost, {
              as: "div",
              attrs: blockViewAttrs,
              stopEvent: stopInteractiveBlockEvent,
              ignoreMutation: () => true,
            });
          },
        });
      }
      if (ext.name === "mcpAppWidget") {
        return McpAppWidget.extend({
          addNodeView() {
            return ReactNodeViewRenderer(McpAppWidgetLazyHost, {
              as: "div",
              attrs: blockViewAttrs,
              stopEvent: stopInteractiveBlockEvent,
              ignoreMutation: () => true,
            });
          },
        });
      }
      // 统一 `@` 提及：Agent/成员插入 `/u/<id>` 链接，页面复用既有 `mention` 原子节点
      if (ext.name === "mention") {
        return Mention.configure({
          suggestion: mentionSuggestion,
          renderHTML({ node }) {
            return [
              "span",
              {
                class: "mention",
                "data-type": "mention",
                "data-id": node.attrs.id,
                "data-label": node.attrs.label || "未命名页面",
              },
              "@" + (node.attrs.label || "未命名页面"),
            ];
          },
        });
      }
      return ext;
    }),
    AuthorTrace.configure({ source: getTraceOptions }),
    // 编辑戳：把「这块是谁最后改的」写进块属性，痕迹层与落库都依赖它
    EditStamp.configure({ selfId: () => getTraceOptions().selfId }),
    collaborationField(ydoc),
    FindReplace,
    SlashMenu,
    NodeLink,
    InlinePlaceholder,
    // 顺序有意义：BlockSelection 在前，有块选区时优先接管方向键与 ⌥↑/↓
    BlockSelection,
    BlockShortcut,
  ];
}
