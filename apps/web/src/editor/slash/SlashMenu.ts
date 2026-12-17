import { Extension } from "@tiptap/core";
import Suggestion, { type SuggestionProps, type SuggestionKeyDownProps } from "@tiptap/suggestion";
import { ReactRenderer } from "@tiptap/react";
import tippy, { type Instance as TippyInstance } from "tippy.js";
import { callOp } from "../../lib/api.ts";
import SlashMenuList, { type SlashMenuListHandle } from "./SlashMenuList.tsx";
import { matchSlashCommands } from "./match-commands.ts";
import { createSlashItemSource } from "./slash-item-source.ts";
import { getInlineDbContext } from "../blocks/inlineDatabaseRuntime.ts";
import type { SlashIconName } from "./slashIcons.tsx";

/** 菜单分组。顺序即渲染顺序，过滤后空组不显示 */
export type SlashGroup = "基础块" | "布局" | "媒体" | "高级块" | "数据库" | "Prompt / Skill";

export const SLASH_GROUP_ORDER: readonly SlashGroup[] = [
  "基础块",
  "布局",
  "媒体",
  "高级块",
  "数据库",
  "Prompt / Skill",
];

export interface SlashCommand {
  id?: string;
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

interface EditorPrompt {
  id: string;
  spaceId: string | null;
  slug: string;
  title: string;
  description: string;
  template: string;
}

function promptCommands(prompts: EditorPrompt[], token: string, spaceId: string | null): SlashCommand[] {
  return prompts.filter((prompt) => prompt.spaceId === null || prompt.spaceId === spaceId).map((prompt) => ({
    id: prompt.id,
    title: prompt.title || prompt.slug,
    description: prompt.description || "插入 Prompt 模板",
    keywords: [prompt.slug, "prompt", "skill", "提示词"],
    group: "Prompt / Skill",
    icon: "template",
    command: ({ editor, range }) => {
      const current = getInlineDbContext(editor);
      if (!editor.isEditable || current.token !== token || current.spaceId !== spaceId) return;
      const content = prompt.template.split(/\r?\n/).map((line) => ({
        type: "paragraph",
        content: line ? [{ type: "text", text: line }] : [],
      }));
      editor.chain().focus().insertContentAt(range, content).run();
    },
  }));
}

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
    let onBuiltInReady: (props: SuggestionProps<SlashCommand>) => void;
    const source = createSlashItemSource(
      () => import("./slashCommands.ts").then(({ SLASH_COMMANDS }) => SLASH_COMMANDS),
      (props: SuggestionProps<SlashCommand>) => onBuiltInReady(props),
    );
    let promptRequest: { token: string; spaceId: string | null; items: Promise<SlashCommand[]> } | undefined;
    return [
      Suggestion({
        editor: this.editor,
        char: "/",
        items: async ({ editor, query }): Promise<SlashCommand[]> => {
          const { token, spaceId } = getInlineDbContext(editor);
          if (token && (promptRequest?.token !== token || promptRequest.spaceId !== spaceId)) {
            const items = callOp<{ prompts: EditorPrompt[] }>("prompt.list", spaceId ? { spaceId } : {}, token)
              .then(({ prompts }) => promptCommands(prompts, token, spaceId))
              .catch(() => []);
            promptRequest = { token, spaceId, items };
          }
          const prompts = token ? promptRequest?.items : undefined;
          const builtIn = await source.load();
          const commands = prompts ? [...builtIn, ...await prompts] : builtIn;
          return matchSlashCommands(commands, query);
        },
        render: () => {
          let renderer: ReactRenderer<SlashMenuListHandle>;
          let popup: TippyInstance[];
          let latestProps: SuggestionProps<SlashCommand>;
          onBuiltInReady = (props) => {
            latestProps = props;
            renderer.updateProps(props);
          };

          return {
            onStart(props: SuggestionProps<SlashCommand>) {
              latestProps = source.update(props);
              renderer = new ReactRenderer(SlashMenuList, {
                props: latestProps,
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
            onUpdate(props: SuggestionProps<SlashCommand>) {
              latestProps = source.update(props);
              renderer.updateProps(latestProps);
              popup[0]?.setProps({
                getReferenceClientRect: props.clientRect as () => DOMRect,
              });
            },
            onKeyDown(props: SuggestionKeyDownProps) {
              if (props.event.key === "Escape") {
                popup[0]?.hide();
                return true;
              }
              if (props.event.key === "Enter" && !renderer.ref && latestProps.items[0]) {
                latestProps.command(latestProps.items[0]);
                return true;
              }
              return renderer.ref?.onKeyDown(props, latestProps) ?? false;
            },
            onExit() {
              source.exit();
              promptRequest = undefined;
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
