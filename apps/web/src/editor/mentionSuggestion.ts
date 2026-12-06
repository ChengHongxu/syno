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
export function createMentionSuggestion(
  getToken: () => string,
  getCurrentNodeId?: () => string,
): Partial<SuggestionOptions> {
  return {
    char: "@",
    // 允许紧跟中文字符或全角标点（如「关联参考文档：@」）直接唤出提及菜单，无需先敲半角空格
    allowedPrefixes: null,
    // 代码块内以及邮箱地址（如 alice@example.com）不弹 @ 菜单
    allow: ({ state, range }) => {
      const $from = state.doc.resolve(range.from);
      if ($from.parent.type.spec.code) return false;
      if ($from.parentOffset > 0) {
        const before = state.doc.textBetween(Math.max(0, range.from - 1), range.from, "");
        if (/[A-Za-z0-9._+-]/.test(before)) return false;
      }
      return true;
    },

    async items({ query }: { query: string }): Promise<MentionItem[]> {
      const q = query.trim();
      const selfId = getCurrentNodeId?.();
      if (!q) {
        try {
          const data = await callOp<{
            nodes: Array<{ id: string; title: string; type?: string; updatedAt?: string }>;
          }>("node.list", { limit: 50 }, getToken());
          return data.nodes
            .filter((n) => n.type !== "record" && n.id !== selfId)
            .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
            .slice(0, 8)
            .map((n) => ({ id: n.id, label: n.title || "未命名页面" }));
        } catch {
          return [];
        }
      }
      try {
        const data = await callOp<{ hits: SearchHit[] }>(
          "search",
          { query: q, limit: 20 },
          getToken(),
        );
        const seen = new Set<string>();
        const result: MentionItem[] = [];
        for (const h of data.hits) {
          if (h.nodeId === selfId || seen.has(h.nodeId)) continue;
          if (!h.title.toLowerCase().includes(q.toLowerCase())) continue;
          seen.add(h.nodeId);
          result.push({ id: h.nodeId, label: h.title || "未命名页面" });
          if (result.length >= 8) break;
        }
        return result;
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
