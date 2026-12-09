import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

export interface FindMatch {
  from: number;
  to: number;
}

export interface FindReplaceState {
  query: string;
  caseSensitive: boolean;
  activeIndex: number;
  matches: FindMatch[];
  decorations: DecorationSet;
}

type FindMeta =
  | { type: "setQuery"; query: string; caseSensitive?: boolean; activeIndex?: number }
  | { type: "setCaseSensitive"; caseSensitive: boolean }
  | { type: "step"; delta: 1 | -1 }
  | { type: "setActive"; index: number }
  | { type: "clear" };

export const FindReplacePluginKey = new PluginKey<FindReplaceState>("syno-find-replace");

const EMPTY_STATE: FindReplaceState = {
  query: "",
  caseSensitive: false,
  activeIndex: -1,
  matches: [],
  decorations: DecorationSet.empty,
};

/** 在整篇文档的所有文本块内查找字面子串（跨行内样式 mark、不跨硬换行/原子节点） */
export function findMatchesInDoc(
  doc: PMNode,
  query: string,
  caseSensitive: boolean,
): FindMatch[] {
  if (!query) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: FindMatch[] = [];

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const segments: Array<{ textStart: number; textEnd: number; docStart: number }> = [];
    let blockText = "";

    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const textStart = blockText.length;
        blockText += child.text;
        segments.push({ textStart, textEnd: blockText.length, docStart: pos + 1 + offset });
      } else {
        // 用哨兵隔开 hardBreak / mention / inlineMath，避免误拼出跨节点匹配
        blockText += "\uFFFC";
      }
    });

    if (!blockText || segments.length === 0) return false;
    const haystack = caseSensitive ? blockText : blockText.toLowerCase();
    let searchFrom = 0;

    const mapOffset = (offset: number, isEnd: boolean): number => {
      for (const seg of segments) {
        if (isEnd ? offset <= seg.textEnd : offset < seg.textEnd) {
          return seg.docStart + Math.max(0, offset - seg.textStart);
        }
      }
      const last = segments[segments.length - 1]!;
      return last.docStart + (last.textEnd - last.textStart);
    };

    while (searchFrom <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) break;
      const from = mapOffset(idx, false);
      const to = mapOffset(idx + needle.length, true);
      if (to > from) matches.push({ from, to });
      searchFrom = idx + Math.max(1, needle.length);
    }
    return false;
  });

  return matches;
}

function buildDecorations(doc: PMNode, matches: readonly FindMatch[], activeIndex: number): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  const decos = matches.map((m, idx) =>
    Decoration.inline(m.from, m.to, {
      class: idx === activeIndex ? "syno-find-match syno-find-match-active" : "syno-find-match",
    }),
  );
  return DecorationSet.create(doc, decos);
}

function recompute(
  doc: PMNode,
  query: string,
  caseSensitive: boolean,
  preferredIndex: number,
): FindReplaceState {
  if (!query) return { ...EMPTY_STATE, caseSensitive };
  const matches = findMatchesInDoc(doc, query, caseSensitive);
  const activeIndex =
    matches.length === 0
      ? -1
      : Math.max(0, Math.min(preferredIndex < 0 ? 0 : preferredIndex, matches.length - 1));
  return {
    query,
    caseSensitive,
    activeIndex,
    matches,
    decorations: buildDecorations(doc, matches, activeIndex),
  };
}

export function createFindReplacePlugin(): Plugin<FindReplaceState> {
  return new Plugin<FindReplaceState>({
    key: FindReplacePluginKey,
    state: {
      init: () => EMPTY_STATE,
      apply(tr, prev, _oldState, newState) {
        const meta = tr.getMeta(FindReplacePluginKey) as FindMeta | undefined;
        if (meta) {
          if (meta.type === "clear") return EMPTY_STATE;
          if (meta.type === "setQuery") {
            return recompute(
              newState.doc,
              meta.query,
              meta.caseSensitive ?? prev.caseSensitive,
              meta.activeIndex ?? 0,
            );
          }
          if (meta.type === "setCaseSensitive") {
            return recompute(newState.doc, prev.query, meta.caseSensitive, 0);
          }
          if (meta.type === "step") {
            if (prev.matches.length === 0) return prev;
            const nextIdx =
              (prev.activeIndex + meta.delta + prev.matches.length) % prev.matches.length;
            return {
              ...prev,
              activeIndex: nextIdx,
              decorations: buildDecorations(newState.doc, prev.matches, nextIdx),
            };
          }
          if (meta.type === "setActive") {
            if (prev.matches.length === 0) return prev;
            const clamped = Math.max(0, Math.min(meta.index, prev.matches.length - 1));
            return {
              ...prev,
              activeIndex: clamped,
              decorations: buildDecorations(newState.doc, prev.matches, clamped),
            };
          }
        }
        if (tr.docChanged && prev.query) {
          return recompute(newState.doc, prev.query, prev.caseSensitive, prev.activeIndex);
        }
        return prev;
      },
    },
    props: {
      decorations(state: EditorState) {
        return FindReplacePluginKey.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
  });
}

export const FindReplace = Extension.create({
  name: "synoFindReplace",
  addProseMirrorPlugins() {
    return [createFindReplacePlugin()];
  },
});

export function getFindReplaceState(state: EditorState): FindReplaceState {
  return FindReplacePluginKey.getState(state) ?? EMPTY_STATE;
}

/** 自动展开包含命中位置的全部折叠块（编辑态派发不入撤销栈事务；只读态仅展开本地 DOM） */
export function revealMatchInToggles(view: EditorView, match: FindMatch): boolean {
  const { doc } = view.state;
  if (match.from < 0 || match.from > doc.content.size) return false;
  const $from = doc.resolve(match.from);
  const closedTogglePositions: number[] = [];
  for (let d = 1; d <= $from.depth; d++) {
    const ancestor = $from.node(d);
    // 命中在折叠块正文（index > 0）且折叠块当前收起时才需要展开
    if (ancestor.type.name === "toggle" && !ancestor.attrs["open"] && $from.index(d) > 0) {
      closedTogglePositions.push($from.before(d));
    }
  }
  if (closedTogglePositions.length === 0) return false;

  if (view.editable) {
    const tr = view.state.tr.setMeta("addToHistory", false);
    for (const pos of closedTogglePositions) {
      const node = tr.doc.nodeAt(pos);
      if (node && node.type.name === "toggle" && !node.attrs["open"]) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, open: true });
      }
    }
    view.dispatch(tr);
    return true;
  }

  try {
    const domAt = view.domAtPos(match.from);
    let cur: HTMLElement | null =
      domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
    while (cur && cur !== view.dom) {
      if (cur.classList.contains("toggle-block")) {
        cur.setAttribute("data-open", "true");
        cur.setAttribute("open", "");
      }
      cur = cur.parentElement;
    }
  } catch {
    // 忽略无头 DOM 环境
  }
  return true;
}

export function scrollActiveMatchIntoView(view: EditorView): void {
  const st = getFindReplaceState(view.state);
  const match = st.activeIndex >= 0 ? st.matches[st.activeIndex] : undefined;
  if (!match) return;
  const openedToggle = revealMatchInToggles(view, match);

  const doScroll = () => {
    if (view.isDestroyed) return;
    const activeEl = view.dom.querySelector<HTMLElement>(".syno-find-match-active");
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    try {
      const domAt = view.domAtPos(match.from);
      const el = domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
      el?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    } catch {
      // 忽略无头环境
    }
  };

  if (openedToggle && typeof window !== "undefined") {
    window.requestAnimationFrame(doScroll);
  } else {
    doScroll();
  }
}

export function setFindQuery(view: EditorView, query: string, caseSensitive?: boolean): void {
  const tr = view.state.tr
    .setMeta(FindReplacePluginKey, { type: "setQuery", query, caseSensitive } satisfies FindMeta)
    .setMeta("addToHistory", false);
  view.dispatch(tr);
  if (query) scrollActiveMatchIntoView(view);
}

export function setFindCaseSensitive(view: EditorView, caseSensitive: boolean): void {
  const tr = view.state.tr
    .setMeta(FindReplacePluginKey, { type: "setCaseSensitive", caseSensitive } satisfies FindMeta)
    .setMeta("addToHistory", false);
  view.dispatch(tr);
  scrollActiveMatchIntoView(view);
}

export function stepFindMatch(view: EditorView, delta: 1 | -1): void {
  const tr = view.state.tr
    .setMeta(FindReplacePluginKey, { type: "step", delta } satisfies FindMeta)
    .setMeta("addToHistory", false);
  view.dispatch(tr);
  scrollActiveMatchIntoView(view);
}

export function clearFindState(view: EditorView): void {
  if (view.isDestroyed) return;
  const tr = view.state.tr
    .setMeta(FindReplacePluginKey, { type: "clear" } satisfies FindMeta)
    .setMeta("addToHistory", false);
  view.dispatch(tr);
}

export function replaceCurrentMatch(view: EditorView, replacement: string): boolean {
  if (!view.editable) return false;
  const st = getFindReplaceState(view.state);
  const match = st.activeIndex >= 0 ? st.matches[st.activeIndex] : undefined;
  if (!match) return false;

  revealMatchInToggles(view, match);
  const afterPos = match.from + replacement.length;
  const tr = view.state.tr.insertText(replacement, match.from, match.to);
  view.dispatch(tr);

  // 替换后跳至替换终点之后的下一处匹配，防止「foo -> foobar」原地死循环
  const nextState = getFindReplaceState(view.state);
  if (nextState.matches.length > 0) {
    const nextIdx = nextState.matches.findIndex((m) => m.from >= afterPos);
    const targetIdx = nextIdx >= 0 ? nextIdx : 0;
    view.dispatch(
      view.state.tr
        .setMeta(FindReplacePluginKey, { type: "setActive", index: targetIdx } satisfies FindMeta)
        .setMeta("addToHistory", false),
    );
    scrollActiveMatchIntoView(view);
  }
  return true;
}

export function replaceAllMatches(view: EditorView, replacement: string): number {
  if (!view.editable) return 0;
  const st = getFindReplaceState(view.state);
  if (st.matches.length === 0) return 0;

  const tr = view.state.tr;
  for (let i = st.matches.length - 1; i >= 0; i--) {
    const m = st.matches[i]!;
    tr.insertText(replacement, m.from, m.to);
  }
  view.dispatch(tr);
  return st.matches.length;
}
