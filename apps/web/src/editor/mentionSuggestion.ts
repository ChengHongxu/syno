import { ReactRenderer } from "@tiptap/react";
import tippy, { type Instance as TippyInstance } from "tippy.js";
import type { SuggestionOptions, SuggestionProps, SuggestionKeyDownProps } from "@tiptap/suggestion";
import { callOp } from "../lib/api.ts";
import MentionList, { type MentionListHandle } from "./MentionList.tsx";
import {
  formatPrincipalMentionText,
  mergeUnifiedMentionItems,
  principalMentionHref,
  principalMentionTitle,
  type MentionItem,
  type MentionPageRecord,
  type MentionPrincipalRecord,
} from "./mentionUtils.ts";

export {
  formatPrincipalMentionText,
  mergeUnifiedMentionItems,
  principalMentionHref,
  principalMentionTitle,
  type MentionItem,
  type MentionPageRecord,
  type MentionPrincipalRecord,
};

interface SearchHit {
  nodeId: string;
  title: string;
}

const PRINCIPAL_CACHE_TTL_MS = 30_000;

interface PrincipalCacheEntry {
  tokenKey: string;
  expiresAt: number;
  principals: MentionPrincipalRecord[];
}

let principalCache: PrincipalCacheEntry | null = null;
let principalInFlight: { tokenKey: string; promise: Promise<MentionPrincipalRecord[]> } | null = null;

export function clearMentionPrincipalCache(): void {
  principalCache = null;
  principalInFlight = null;
}

async function fetchCachedPrincipals(token: string): Promise<MentionPrincipalRecord[]> {
  const tokenKey = token.slice(-16);
  const now = Date.now();
  if (principalCache && principalCache.tokenKey === tokenKey && principalCache.expiresAt > now) {
    return principalCache.principals;
  }
  if (principalInFlight && principalInFlight.tokenKey === tokenKey) {
    return principalInFlight.promise;
  }
  const promise = callOp<{ principals: MentionPrincipalRecord[] }>("principal.list", {}, token)
    .then((res) => {
      const list = Array.isArray(res.principals) ? res.principals : [];
      principalCache = {
        tokenKey,
        expiresAt: Date.now() + PRINCIPAL_CACHE_TTL_MS,
        principals: list,
      };
      return list;
    })
    .catch(() => [])
    .finally(() => {
      if (principalInFlight?.promise === promise) {
        principalInFlight = null;
      }
    });
  principalInFlight = { tokenKey, promise };
  return promise;
}

async function fetchMentionPages(
  query: string,
  token: string,
  selfId?: string,
): Promise<MentionPageRecord[]> {
  if (!query) {
    try {
      const data = await callOp<{
        nodes: Array<{ id: string; title: string; type?: string; updatedAt?: string }>;
      }>("node.list", { limit: 50 }, token);
      return data.nodes
        .filter((n) => n.type !== "record" && n.id !== selfId)
        .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
        .slice(0, 8)
        .map((n) => ({ id: n.id, title: n.title || "未命名页面" }));
    } catch {
      return [];
    }
  }
  try {
    const data = await callOp<{ hits: SearchHit[] }>("search", { query, limit: 20 }, token);
    const seen = new Set<string>();
    const result: MentionPageRecord[] = [];
    for (const h of data.hits) {
      if (h.nodeId === selfId || seen.has(h.nodeId)) continue;
      if (!h.title.toLowerCase().includes(query.toLowerCase())) continue;
      seen.add(h.nodeId);
      result.push({ id: h.nodeId, title: h.title || "未命名页面" });
      if (result.length >= 8) break;
    }
    return result;
  } catch {
    return [];
  }
}

/**
 * 工厂函数：返回统一 `@mention`（Agent / 成员 / 页面）的 suggestion 配置。
 *
 * - 选中 Agent 或成员时插入带 `/u/<principalId>` 链接的 `@handle` 文本并取消后续链接继承，
 *   确保 `packages/blocks` 的 `extractPrincipalMentions` 与 `packages/operations` 的
 *   `syncNodeMentions` / `agent.mention` Outbox 实时识别并触发唤醒。
 * - 选中页面时保持原有 `mention` 原子节点不变。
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
      const token = getToken();
      const selfId = getCurrentNodeId?.();
      const [principals, pages] = await Promise.all([
        fetchCachedPrincipals(token),
        fetchMentionPages(q, token, selfId),
      ]);
      return mergeUnifiedMentionItems(principals, pages, q);
    },

    command({ editor, range, props }) {
      const item = props as MentionItem;
      const nodeAfter = editor.view.state.selection.$to.nodeAfter;
      const targetRange = nodeAfter?.text?.startsWith(" ")
        ? { from: range.from, to: range.to + 1 }
        : range;

      if (item.kind === "agent" || item.kind === "human") {
        editor
          .chain()
          .focus()
          .insertContentAt(targetRange, [
            {
              type: "text",
              text: formatPrincipalMentionText(item),
              marks: [
                {
                  type: "link",
                  attrs: {
                    href: principalMentionHref(item.id),
                    title: principalMentionTitle(item),
                  },
                },
              ],
            },
            { type: "text", text: " " },
          ])
          .unsetMark("link")
          .run();
      } else {
        editor
          .chain()
          .focus()
          .insertContentAt(targetRange, [
            {
              type: "mention",
              attrs: {
                id: item.id,
                label: item.label || "未命名页面",
              },
            },
            { type: "text", text: " " },
          ])
          .run();
      }

      editor.view.dom.ownerDocument.defaultView?.getSelection()?.collapseToEnd();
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
