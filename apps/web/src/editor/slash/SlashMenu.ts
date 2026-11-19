import { Extension } from "@tiptap/core";
import Suggestion, { type SuggestionProps, type SuggestionKeyDownProps } from "@tiptap/suggestion";
import { ReactRenderer } from "@tiptap/react";
import tippy, { type Instance as TippyInstance } from "tippy.js";
import SlashMenuList from "./SlashMenuList.tsx";
import { requestBlockPicker, requestPagePicker } from "../nodelink/NodeLink.tsx";
import type { SlashIconName } from "../../components/icons.tsx";

/** 菜单分组。顺序即渲染顺序，过滤后空组不显示 */
export type SlashGroup = "基础块" | "媒体" | "数据库";

export const SLASH_GROUP_ORDER: readonly SlashGroup[] = ["基础块", "媒体", "数据库"];

export interface SlashCommand {
  title: string;
  description: string;
  /** 英文与常用别名，支持不切输入法盲打 /callout、/todo、/h1 等 */
  keywords?: readonly string[];
  /** 图标名，渲染时在 components/icons.tsx 里查表（这里不能写 JSX） */
  icon: SlashIconName;
  /** 分组标题。过滤时按组收拢，同组连续 */
  group: SlashGroup;
  command: (props: SuggestionProps) => void;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  {
    title: "正文",
    group: "基础块",
    description: "普通段落",
    keywords: ["p", "paragraph", "text", "plain"],
    icon: "paragraph",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setParagraph().run();
    },
  },
  {
    title: "标题 1",
    group: "基础块",
    description: "大标题",
    keywords: ["h1", "heading1", "heading 1", "title"],
    icon: "heading1",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run();
    },
  },
  {
    title: "标题 2",
    group: "基础块",
    description: "中标题",
    keywords: ["h2", "heading2", "heading 2", "subtitle"],
    icon: "heading2",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run();
    },
  },
  {
    title: "标题 3",
    group: "基础块",
    description: "小标题",
    keywords: ["h3", "heading3", "heading 3"],
    icon: "heading3",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run();
    },
  },
  {
    title: "无序列表",
    group: "基础块",
    description: "项目符号列表",
    keywords: ["ul", "bullet", "bulleted", "list"],
    icon: "bulletList",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBulletList().run();
    },
  },
  {
    title: "有序列表",
    group: "基础块",
    description: "编号列表",
    keywords: ["ol", "number", "numbered", "ordered", "list"],
    icon: "orderedList",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleOrderedList().run();
    },
  },
  {
    title: "待办",
    group: "基础块",
    description: "任务列表",
    keywords: ["todo", "to-do", "task", "check", "checkbox", "checklist"],
    icon: "taskList",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleTaskList().run();
    },
  },
  {
    title: "引用",
    group: "基础块",
    description: "块引用",
    keywords: ["quote", "blockquote", "citation"],
    icon: "quote",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setBlockquote().run();
    },
  },
  {
    title: "代码块",
    group: "基础块",
    description: "等宽代码",
    keywords: ["code", "codeblock", "pre", "snippet"],
    icon: "code",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setCodeBlock().run();
    },
  },
  {
    title: "分隔线",
    group: "基础块",
    description: "水平分隔",
    keywords: ["hr", "divider", "line", "rule"],
    icon: "divider",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHorizontalRule().run();
    },
  },
  {
    title: "强调块",
    group: "基础块",
    description: "带色调的提示框",
    keywords: ["callout", "alert", "info", "note", "tip", "warning", "提示", "高亮"],
    icon: "callout",
    command: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: "callout",
          attrs: { tone: "note" },
          content: [{ type: "paragraph" }],
        })
        .run();
    },
  },
  {
    title: "折叠块",
    group: "基础块",
    description: "可收起的正文",
    keywords: ["toggle", "collapse", "details", "accordion", "折叠列表"],
    icon: "toggle",
    command: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: "toggle",
          attrs: { summary: "折叠内容", open: true },
          content: [{ type: "paragraph" }],
        })
        .run();
    },
  },
  {
    title: "页面引用",
    group: "数据库",
    description: "链接到另一篇文档",
    keywords: ["page", "link", "subpage", "mention", "ref", "链接", "文档"],
    icon: "pageLink",
    command: ({ editor, range }) => {
      // 斜杠串先删掉，插入点落在原位置；选择器随后打开
      editor.chain().focus().deleteRange(range).run();
      requestPagePicker(editor, { from: range.from, to: range.from });
    },
  },
  {
    title: "块引用",
    group: "数据库",
    description: "引用任意文档的具体块 (( ))",
    keywords: ["blockref", "block", "((", "块引用", "引用块"],
    icon: "blockRef",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run();
      requestBlockPicker(editor, { from: range.from, to: range.from }, "ref");
    },
  },
  {
    title: "同步嵌入块",
    group: "数据库",
    description: "跨文档实时嵌入一个块的内容",
    keywords: ["embed", "transclude", "transclusion", "嵌入", "同步块"],
    icon: "embedBlock",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run();
      requestBlockPicker(editor, { from: range.from, to: range.from }, "embed");
    },
  },
  {
    title: "表格",
    group: "数据库",
    description: "3×3 表格",
    keywords: ["table", "grid"],
    icon: "table",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    },
  },
  {
    title: "图片",
    group: "媒体",
    description: "按 URL 插入",
    keywords: ["img", "image", "picture", "photo"],
    icon: "image",
    command: ({ editor, range }) => {
      // 只收 URL：base64 会把正文撑成几 MB，而正文要整体进 JSONB 与 Yjs
      const src = window.prompt("图片地址（http/https）");
      if (!src) {
        editor.chain().focus().deleteRange(range).run();
        return;
      }
      if (!/^https?:\/\//i.test(src)) {
        window.alert("只接受 http/https 图片地址");
        editor.chain().focus().deleteRange(range).run();
        return;
      }
      editor.chain().focus().deleteRange(range).setImage({ src }).run();
    },
  },
];

/**
 * 斜杠菜单 Tiptap Extension。
 * 在空行输入 / 触发菜单，支持过滤、键盘导航、ESC 关闭。
 */
export const SlashMenu = Extension.create({
  name: "slashMenu",

  addOptions() {
    return {
      suggestion: {
        char: "/",
        command: ({ editor, range, props }: { editor: Parameters<SlashCommand["command"]>[0]["editor"]; range: Parameters<SlashCommand["command"]>[0]["range"]; props: SlashCommand }) => {
          props.command({ editor, range } as SuggestionProps);
        },
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        char: "/",
        items: ({ query }: { query: string }): SlashCommand[] => {
          const q = query.trim().toLowerCase();
          if (!q) return SLASH_COMMANDS;
          return SLASH_COMMANDS.filter(
            (c) =>
              c.title.toLowerCase().includes(q) ||
              c.description.toLowerCase().includes(q) ||
              c.keywords?.some((k) => k.toLowerCase().includes(q)),
          );
        },
        render: () => {
          let renderer: ReactRenderer<{ onKeyDown: (p: SuggestionKeyDownProps) => boolean }>;
          let popup: TippyInstance[];

          return {
            onStart(props: SuggestionProps) {
              renderer = new ReactRenderer(SlashMenuList, {
                props,
                editor: props.editor,
              });

              popup = tippy("body", {
                getReferenceClientRect: props.clientRect as () => DOMRect,
                appendTo: () => document.body,
                content: renderer.element,
                showOnCreate: true,
                interactive: true,
                trigger: "manual",
                placement: "bottom-start",
                // tippy 默认的 .tippy-box 自带 #333 背景 + 圆角，包在菜单外面
                // 会露出一圈深色边。外观全由 SlashMenuList 的 .list 负责，
                // 这里只给它一个主题名，由样式表把默认主题清零
                theme: "syno-menu",
                arrow: false,
              });
            },
            onUpdate(props: SuggestionProps) {
              renderer.updateProps(props);
              popup[0]?.setProps({
                getReferenceClientRect: props.clientRect as () => DOMRect,
              });
            },
            onKeyDown(props: SuggestionKeyDownProps) {
              if (props.event.key === "Escape") {
                popup[0]?.hide();
                return true;
              }
              return renderer.ref?.onKeyDown(props) ?? false;
            },
            onExit() {
              popup[0]?.destroy();
              renderer.destroy();
            },
          };
        },
        command: ({
          editor,
          range,
          props,
        }: {
          editor: SuggestionProps["editor"];
          range: SuggestionProps["range"];
          props: SlashCommand;
        }) => {
          props.command({ editor, range } as SuggestionProps);
        },
      }),
    ];
  },
});
