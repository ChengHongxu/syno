import { ReactRenderer } from "@tiptap/react";
import tippy, { type Instance as TippyInstance } from "tippy.js";
import type { SuggestionOptions, SuggestionProps, SuggestionKeyDownProps } from "@tiptap/suggestion";
import { callOp } from "../lib/api.ts";
import MentionList, { type MentionItem, type MentionListHandle } from "./MentionList.tsx";

interface SearchHit {
  nodeId: string;
  title: string;
}

/**
 * 工厂函数：返回 Mention extension 的 suggestion 配置。
 *
 * token 经 getter 读取，这样即使 token prop 变化，编辑器实例无需重建：
 * EditorPane 保持 ref 的最新值，getter 每次都读最新的，和 AuthorTrace
 * 用 source: () => traceRef.current 的模式完全一致。
 */
export function createMentionSuggestion(getToken: () => string): Partial<SuggestionOptions> {
  return {
    char: "@",

    async items({ query }: { query: string }): Promise<MentionItem[]> {
      const q = query.trim();
      if (!q) return [];
      try {
        const data = await callOp<{ hits: SearchHit[] }>(
          "search",
          { query: q, limit: 8 },
          getToken(),
        );
        return data.hits
          .filter((h) => h.title.toLowerCase().includes(q.toLowerCase()))
          .slice(0, 8)
          .map((h) => ({ id: h.nodeId, label: h.title }));
      } catch {
        return [];
      }
    },

    render() {
      let renderer: ReactRenderer<MentionListHandle>;
      let popup: TippyInstance[];

      return {
        onStart(props: SuggestionProps) {
          renderer = new ReactRenderer(MentionList, {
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
  };
}
