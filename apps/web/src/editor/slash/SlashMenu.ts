import { Extension } from "@tiptap/core";
import Suggestion, { type SuggestionProps, type SuggestionKeyDownProps } from "@tiptap/suggestion";
import { ReactRenderer } from "@tiptap/react";
import tippy, { type Instance as TippyInstance } from "tippy.js";
import SlashMenuList from "./SlashMenuList.tsx";

export interface SlashCommand {
  title: string;
  description: string;
  icon: string;
  command: (props: SuggestionProps) => void;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  {
    title: "正文",
    description: "普通段落",
    icon: "¶",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setParagraph().run();
    },
  },
  {
    title: "标题 1",
    description: "大标题",
    icon: "H1",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run();
    },
  },
  {
    title: "标题 2",
    description: "中标题",
    icon: "H2",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run();
    },
  },
  {
    title: "标题 3",
    description: "小标题",
    icon: "H3",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run();
    },
  },
  {
    title: "无序列表",
    description: "项目符号列表",
    icon: "•",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBulletList().run();
    },
  },
  {
    title: "有序列表",
    description: "编号列表",
    icon: "1.",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleOrderedList().run();
    },
  },
  {
    title: "待办",
    description: "任务列表",
    icon: "☐",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleTaskList().run();
    },
  },
  {
    title: "引用",
    description: "块引用",
    icon: "“",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setBlockquote().run();
    },
  },
  {
    title: "代码块",
    description: "等宽代码",
    icon: "</>",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setCodeBlock().run();
    },
  },
  {
    title: "分隔线",
    description: "水平分隔",
    icon: "—",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHorizontalRule().run();
    },
  },
  {
    title: "强调块",
    description: "带色调的提示框",
    icon: "!",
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
    description: "可收起的正文",
    icon: "▸",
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
    title: "表格",
    description: "3×3 表格",
    icon: "▦",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    },
  },
  {
    title: "图片",
    description: "按 URL 插入",
    icon: "▣",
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
          if (!query) return SLASH_COMMANDS;
          const q = query.toLowerCase();
          return SLASH_COMMANDS.filter(
            (c) =>
              c.title.toLowerCase().includes(q) ||
              c.description.toLowerCase().includes(q),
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
