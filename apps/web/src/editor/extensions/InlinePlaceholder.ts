import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface InlinePlaceholderOptions {
  placeholder: string;
}

interface PlaceholderPluginState {
  isComposing: boolean;
  hasDomText: boolean;
}

export const INLINE_PLACEHOLDER_KEY = new PluginKey<PlaceholderPluginState>("synoInlinePlaceholder");

const DEFAULT_PLACEHOLDER = "输入「/」插入块，或「[[」引用页面…";

function isSingleEmptyParagraph(state: EditorState): boolean {
  if (state.doc.childCount !== 1) return false;
  const firstChild = state.doc.firstChild;
  return Boolean(firstChild && firstChild.type.name === "paragraph" && firstChild.content.size === 0);
}

/**
 * Notion 风格行内占位提示（零外部依赖、Enter 与中文 IME 安全）：
 * - 仅在可编辑、非 IME 组字、DOM 无未同步文本、且文档严格为单个空段落时装饰首段
 * - 按 Enter 生成第 2 段后 childCount 变为 2，占位立即隐藏，不与光标或新行重叠
 * - compositionstart 与 input 键入字符瞬间隐藏，避免中文拼音候选与占位重叠
 */
export const InlinePlaceholder = Extension.create<InlinePlaceholderOptions>({
  name: "inlinePlaceholder",

  addOptions() {
    return {
      placeholder: DEFAULT_PLACEHOLDER,
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const placeholder = this.options.placeholder;

    return [
      new Plugin<PlaceholderPluginState>({
        key: INLINE_PLACEHOLDER_KEY,
        state: {
          init(): PlaceholderPluginState {
            return { isComposing: false, hasDomText: false };
          },
          apply(tr, prev): PlaceholderPluginState {
            const meta = tr.getMeta(INLINE_PLACEHOLDER_KEY) as
              | Partial<PlaceholderPluginState>
              | undefined;
            let next = prev;
            if (tr.docChanged && next.hasDomText) {
              next = { ...next, hasDomText: false };
            }
            if (meta) {
              const isComposing = meta.isComposing ?? next.isComposing;
              const hasDomText = meta.hasDomText ?? next.hasDomText;
              if (isComposing !== next.isComposing || hasDomText !== next.hasDomText) {
                next = { isComposing, hasDomText };
              }
            }
            return next;
          },
        },
        props: {
          decorations(state) {
            if (!editor.isEditable) return DecorationSet.empty;
            const pluginState = INLINE_PLACEHOLDER_KEY.getState(state);
            if (pluginState?.isComposing || pluginState?.hasDomText) {
              return DecorationSet.empty;
            }
            if (!isSingleEmptyParagraph(state)) return DecorationSet.empty;
            const firstChild = state.doc.firstChild;
            if (!firstChild) return DecorationSet.empty;
            return DecorationSet.create(state.doc, [
              Decoration.node(0, firstChild.nodeSize, {
                class: "syno-empty-placeholder",
                "data-placeholder": placeholder,
              }),
            ]);
          },
          handleDOMEvents: {
            compositionstart(view) {
              const cur = INLINE_PLACEHOLDER_KEY.getState(view.state);
              if (cur && !cur.isComposing && isSingleEmptyParagraph(view.state)) {
                view.dispatch(
                  view.state.tr
                    .setMeta(INLINE_PLACEHOLDER_KEY, { isComposing: true })
                    .setMeta("addToHistory", false),
                );
              }
              return false;
            },
            compositionend(view) {
              const cur = INLINE_PLACEHOLDER_KEY.getState(view.state);
              if (!cur || (!cur.isComposing && !cur.hasDomText)) return false;
              const hasDomText =
                isSingleEmptyParagraph(view.state) && (view.dom.textContent?.length ?? 0) > 0;
              view.dispatch(
                view.state.tr
                  .setMeta(INLINE_PLACEHOLDER_KEY, {
                    isComposing: false,
                    hasDomText,
                  })
                  .setMeta("addToHistory", false),
              );
              return false;
            },
            input(view, event) {
              const cur = INLINE_PLACEHOLDER_KEY.getState(view.state);
              if (!cur) return false;
              const singleEmpty = isSingleEmptyParagraph(view.state);
              if (!singleEmpty && !cur.hasDomText && !cur.isComposing) return false;
              const hasDomText = singleEmpty && (view.dom.textContent?.length ?? 0) > 0;
              const inputIsComposing =
                typeof InputEvent !== "undefined" && event instanceof InputEvent
                  ? event.isComposing
                  : cur.isComposing;
              if (hasDomText !== cur.hasDomText || inputIsComposing !== cur.isComposing) {
                view.dispatch(
                  view.state.tr
                    .setMeta(INLINE_PLACEHOLDER_KEY, {
                      isComposing: inputIsComposing,
                      hasDomText,
                    })
                    .setMeta("addToHistory", false),
                );
              }
              return false;
            },
            blur(view) {
              const cur = INLINE_PLACEHOLDER_KEY.getState(view.state);
              if (cur && (cur.isComposing || cur.hasDomText)) {
                view.dispatch(
                  view.state.tr
                    .setMeta(INLINE_PLACEHOLDER_KEY, {
                      isComposing: false,
                      hasDomText: false,
                    })
                    .setMeta("addToHistory", false),
                );
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
