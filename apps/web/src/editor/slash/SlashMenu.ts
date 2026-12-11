import { Extension } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import Suggestion, { type SuggestionProps, type SuggestionKeyDownProps } from "@tiptap/suggestion";
import { ReactRenderer } from "@tiptap/react";
import tippy, { type Instance as TippyInstance } from "tippy.js";
import { callOp } from "../../lib/api.ts";
import SlashMenuList, { type SlashMenuListHandle } from "./SlashMenuList.tsx";
import { matchSlashCommands } from "./match-commands.ts";
import { requestBlockPicker, requestPagePicker } from "../nodelink/NodeLink.tsx";
import { requestImagePicker } from "../blocks/imageUpload.ts";
import {
  getInlineDbContext,
  requestInlineDatabaseCreate,
  requestLinkedDatabasePicker,
  requestSubpageCreate,
  requestTemplatePicker,
} from "../blocks/inlineDatabaseRuntime.ts";
import type { SlashIconName } from "../../components/icons.tsx";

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

function insertToggleBlock(
  editor: SuggestionProps["editor"],
  range: SuggestionProps["range"],
  level: 0 | 1 | 2 | 3,
): void {
  editor
    .chain()
    .focus()
    .deleteRange(range)
    .insertContent({
      type: "toggle",
      attrs: { open: true, level },
      content: [{ type: "toggleTitle" }, { type: "paragraph" }],
    })
    .run();

  const { state, view } = editor;
  const { $from } = state.selection;
  let togglePos = -1;
  for (let d = $from.depth; d >= 0; d--) {
    if ($from.node(d).type.name === "toggle") {
      togglePos = $from.before(d);
      break;
    }
  }
  if (togglePos < 0) {
    const prev = $from.nodeBefore;
    if (prev?.type.name === "toggle") {
      togglePos = $from.pos - prev.nodeSize;
    }
  }
  if (togglePos >= 0) {
    const titleInnerPos = Math.min(togglePos + 2, state.doc.content.size);
    view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(titleInnerPos))));
    view.focus();
  }
}

function insertColumnsBlock(
  editor: SuggestionProps["editor"],
  range: SuggestionProps["range"],
  count: number,
): void {
  editor.chain().focus().deleteRange(range).insertColumns(count).run();
  const { state, view } = editor;
  const { $from } = state.selection;
  let listPos = -1;
  for (let d = $from.depth; d >= 0; d--) {
    if ($from.node(d).type.name === "columnList") {
      listPos = $from.before(d);
      break;
    }
  }
  if (listPos < 0) {
    const prev = $from.nodeBefore;
    if (prev?.type.name === "columnList") {
      listPos = $from.pos - prev.nodeSize;
    }
  }
  if (listPos >= 0) {
    // columnList(pos) -> column(+1) -> paragraph(+2) -> text(+3)
    const firstColText = Math.min(listPos + 3, state.doc.content.size);
    view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(firstColText))));
    view.focus();
  }
}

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
    title: "目录",
    group: "基础块",
    description: "自动汇总文档中的全部标题",
    keywords: ["toc", "mulu", "outline", "contents", "目录", "大纲"],
    icon: "toc",
    command: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent([{ type: "toc" }, { type: "paragraph" }])
        .run();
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
          attrs: { tone: "note", icon: "💡" },
          content: [{ type: "paragraph" }],
        })
        .run();

      // 将光标精准定位到刚插入的 callout 内部段落，避免 ReactNodeView 挂载时落到块外
      const { state, view } = editor;
      const { $from } = state.selection;
      let calloutPos = -1;
      for (let d = $from.depth; d >= 0; d--) {
        if ($from.node(d).type.name === "callout") {
          calloutPos = $from.before(d);
          break;
        }
      }
      if (calloutPos < 0) {
        const prev = $from.nodeBefore;
        if (prev?.type.name === "callout") {
          calloutPos = $from.pos - prev.nodeSize;
        }
      }
      if (calloutPos >= 0) {
        const innerPos = Math.min(calloutPos + 2, state.doc.content.size);
        view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(innerPos))));
        view.focus();
      }
    },
  },
  {
    title: "折叠块",
    group: "基础块",
    description: "可收起的正文",
    keywords: ["toggle", "collapse", "details", "accordion", "折叠列表"],
    icon: "toggle",
    command: ({ editor, range }) => {
      insertToggleBlock(editor, range, 0);
    },
  },
  {
    title: "折叠一级标题",
    group: "基础块",
    description: "可收起的大标题",
    keywords: ["toggle-h1", "toggleh1", "th1", "折叠标题", "折叠一级标题"],
    icon: "toggleH1",
    command: ({ editor, range }) => {
      insertToggleBlock(editor, range, 1);
    },
  },
  {
    title: "折叠二级标题",
    group: "基础块",
    description: "可收起的中标题",
    keywords: ["toggle-h2", "toggleh2", "th2", "折叠标题", "折叠二级标题"],
    icon: "toggleH2",
    command: ({ editor, range }) => {
      insertToggleBlock(editor, range, 2);
    },
  },
  {
    title: "折叠三级标题",
    group: "基础块",
    description: "可收起的小标题",
    keywords: ["toggle-h3", "toggleh3", "th3", "折叠标题", "折叠三级标题"],
    icon: "toggleH3",
    command: ({ editor, range }) => {
      insertToggleBlock(editor, range, 3);
    },
  },
  {
    title: "2 栏分栏",
    group: "布局",
    description: "创建左右 2 列并排布局",
    keywords: ["2col", "2columns", "columns", "col", "两栏", "2栏", "分栏", "布局"],
    icon: "columns2",
    command: ({ editor, range }) => {
      insertColumnsBlock(editor, range, 2);
    },
  },
  {
    title: "3 栏分栏",
    group: "布局",
    description: "创建 3 列并排布局",
    keywords: ["3col", "3columns", "columns", "三栏", "3栏", "分栏", "布局"],
    icon: "columns3",
    command: ({ editor, range }) => {
      insertColumnsBlock(editor, range, 3);
    },
  },
  {
    title: "子页面",
    group: "高级块",
    description: "在当前页面下新建并嵌入子页面卡片",
    keywords: ["page", "subpage", "child", "子页面", "新建子页"],
    icon: "subpage",
    command: ({ editor, range }) => {
      const from = range.from;
      editor.chain().focus().deleteRange(range).run();
      requestSubpageCreate(editor, { from, to: from });
    },
  },
  {
    title: "数学公式块",
    group: "高级块",
    description: "使用 LaTeX 渲染块级数学公式",
    keywords: ["math", "latex", "equation", "formula", "katex", "公式", "数学公式"],
    icon: "math",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertMathBlock("").run();
    },
  },
  {
    title: "行内数学公式",
    group: "高级块",
    description: "在正文行内插入 LaTeX 公式（也可输入 $公式$）",
    keywords: ["inline-math", "inlinemath", "im", "行内公式", "公式"],
    icon: "math",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertInlineMath("").run();
    },
  },
  {
    title: "Mermaid 图表",
    group: "高级块",
    description: "使用 Mermaid 语法绘制流程图、时序图等",
    keywords: ["mermaid", "mmd", "diagram", "flowchart", "sequence", "chart", "图表", "流程图", "时序图"],
    icon: "code",
    command: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: "codeBlock",
          attrs: { language: "mermaid" },
          content: [
            {
              type: "text",
              text: "flowchart TD\n  A[开始] --> B{判断}\n  B -->|通过| C[完成]\n  B -->|重试| A",
            },
          ],
        })
        .run();
    },
  },
  {
    title: "网页书签",
    group: "媒体",
    description: "粘贴网址生成带摘要的书签卡片",
    keywords: ["bookmark", "web", "url", "link-card", "书签", "网页书签"],
    icon: "bookmark",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertBookmark({}).run();
    },
  },
  {
    title: "文件附件",
    group: "媒体",
    description: "上传并嵌入可供下载的文件附件",
    keywords: ["file", "attachment", "upload", "pdf", "文件", "附件"],
    icon: "file",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertFileBlock({}).run();
    },
  },
  {
    title: "页面引用",
    group: "数据库",
    description: "链接到另一篇文档",
    keywords: ["pagelink", "link-to-page", "link", "mention", "ref", "链接", "文档", "引用页面"],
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
    title: "内联数据库",
    group: "数据库",
    description: "在文档内创建可多视图切换的结构化数据库",
    keywords: ["database", "db", "inline-db", "table", "数据库", "表格", "内联数据库"],
    icon: "inlineDatabase",
    command: ({ editor, range }) => {
      const from = range.from;
      editor.chain().focus().deleteRange(range).run();
      requestInlineDatabaseCreate(editor, { from, to: from });
    },
  },
  {
    title: "链接数据库视图",
    group: "数据库",
    description: "嵌入已有数据库的实时同步视图",
    keywords: ["linked-db", "linked", "链接数据库", "关联视图", "链接视图"],
    icon: "linkedDatabase",
    command: ({ editor, range }) => {
      const from = range.from;
      editor.chain().focus().deleteRange(range).run();
      requestLinkedDatabasePicker(editor, { from, to: from });
    },
  },
  {
    title: "跨库查询视图",
    group: "数据库",
    description: "按类型、标签、复核状态实时汇总跨空间页面",
    keywords: ["query", "bases", "view", "filter", "查询", "跨库查询", "视图"],
    icon: "queryView",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertQueryView({}).run();
    },
  },
  {
    title: "MCP App 沙箱组件",
    group: "高级块",
    description: "嵌入 SEP-1865 隔离沙箱交互式扩展组件",
    keywords: ["widget", "mcp", "app", "iframe", "plugin", "组件", "沙箱", "插件"],
    icon: "mcpWidget",
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertMcpAppWidget({}).run();
    },
  },
  {
    title: "从模板插入",
    group: "高级块",
    description: "选择工作区页面模板并填充变量插入正文或建页",
    keywords: ["template", "tpl", "snippet", "模板", "从模板插入"],
    icon: "template",
    command: ({ editor, range }) => {
      const from = range.from;
      editor.chain().focus().deleteRange(range).run();
      requestTemplatePicker(editor, { from, to: from });
    },
  },
  {
    title: "图片",
    group: "媒体",
    description: "上传图片或嵌入链接",
    keywords: ["img", "image", "picture", "photo", "图片", "上传"],
    icon: "image",
    command: ({ editor, range }) => {
      const from = range.from;
      editor.chain().focus().deleteRange(range).run();
      requestImagePicker(editor, { from, to: from });
    },
  },
];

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
          const commands = token && promptRequest ? [...SLASH_COMMANDS, ...await promptRequest.items] : SLASH_COMMANDS;
          return matchSlashCommands(commands, query);
        },
        render: () => {
          let renderer: ReactRenderer<SlashMenuListHandle>;
          let popup: TippyInstance[];
          let latestProps: SuggestionProps<SlashCommand>;
          const visibleItems = (props: SuggestionProps<SlashCommand>) =>
            props.loading ? { ...props, items: matchSlashCommands(SLASH_COMMANDS, props.query) } : props;

          return {
            onStart(props: SuggestionProps<SlashCommand>) {
              latestProps = visibleItems(props);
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
              latestProps = visibleItems(props);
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
