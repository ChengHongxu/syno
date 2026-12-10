/**
 * 作者痕迹。
 *
 * 块上的 author 存的是 principal id（ULID），不是 `agent:` 前缀 ——
 * 用前缀判断「这是不是 Agent 写的」永远是假。所以这里由调用方给出
 * 主体集合，插件只负责把判定结果写成 class，CSS 只管画。
 *
 * 只标「别人」：本人写的块没有任何标记，否则整篇文档都会带上边线，
 * 痕迹就不再是痕迹。
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_AUTHOR, BLOCK_LAST_EDIT, BLOCK_NODE_TYPES } from "./extensions.js";

export const AuthorTraceKey = new PluginKey<DecorationSet>("authorTrace");

export interface AuthorTraceOptions {
  /** 当前用户的 principal id。空字符串表示还没取到，此时不做任何标记。 */
  selfId: string;
  /** agent 类型主体的 id 集合 */
  agentIds: ReadonlySet<string>;
}

/**
 * 这个块当前是谁的墨迹。
 *
 * lastEdit 优先：人类起草、Agent 改过的块，笔迹已经是 Agent 的了。
 * 旧数据没有 lastEdit（M2-B 之前落库的块），退回 author。
 */
export function inkOwner(node: PMNode): string | null {
  return (
    (node.attrs[BLOCK_LAST_EDIT] as string | null) ??
    (node.attrs[BLOCK_AUTHOR] as string | null) ??
    null
  );
}

function buildBlockDecoration(
  node: PMNode,
  pos: number,
  options: AuthorTraceOptions,
): Decoration | null {
  const owner = inkOwner(node);
  if (!owner || owner === options.selfId) return null;
  if (options.agentIds.has(owner)) {
    // is-agent：Agent 的笔迹；is-agent-pending：还没被人类碰过 ——
    // 后者叠加 wash 底色，人类下次编辑该块时 lastEdit 换成自己，wash 退去。
    const pending = (node.attrs[BLOCK_LAST_EDIT] as string | null) === owner;
    return Decoration.node(pos, pos + node.nodeSize, {
      class: pending ? "is-agent is-agent-pending" : "is-agent",
    });
  }
  return Decoration.node(pos, pos + node.nodeSize, { class: "is-other-human" });
}

function collectChangedRanges(tr: Transaction): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  for (let i = 0; i < tr.mapping.maps.length; i++) {
    const stepMap = tr.mapping.maps[i]!;
    const rest = tr.mapping.slice(i + 1);
    let hadMapRange = false;
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      hadMapRange = true;
      const from = rest.map(newStart, -1);
      const to = rest.map(newEnd, 1);
      ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
    });
    if (!hadMapRange) {
      const step = tr.steps[i] as { pos?: number; from?: number; to?: number } | undefined;
      if (step && typeof step.pos === "number") {
        const mappedPos = rest.map(step.pos, -1);
        ranges.push({ from: mappedPos, to: mappedPos + 1 });
      } else if (step && typeof step.from === "number" && typeof step.to === "number") {
        const from = rest.map(step.from, -1);
        const to = rest.map(step.to, 1);
        ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
      }
    }
  }
  return ranges;
}

/**
 * 纯函数形式，测试直接用它。Extension 只是把它包一层给编辑器用。
 *
 * 传入取值函数而不是值：编辑器只在挂载时建一次插件，而主体信息是异步取到的。
 * 取到后由调用方 dispatch 一个带 AuthorTraceKey meta 的空事务触发重算。
 */
export function authorTracePlugin(source: () => AuthorTraceOptions): Plugin<DecorationSet> {
  let lastSelfId = "";
  let lastAgentIds: ReadonlySet<string> | null = null;

  const build = (doc: Parameters<typeof DecorationSet.create>[0]): DecorationSet => {
    const options = source();
    lastSelfId = options.selfId;
    lastAgentIds = options.agentIds;
    if (!options.selfId) return DecorationSet.empty;
    const decorations: Decoration[] = [];
    doc.descendants((node, pos) => {
      if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
      const dec = buildBlockDecoration(node, pos, options);
      if (dec) decorations.push(dec);
      return false;
    });
    return DecorationSet.create(doc, decorations);
  };

  return new Plugin<DecorationSet>({
    key: AuthorTraceKey,
    state: {
      init: (_, state) => build(state.doc),
      apply(tr, prev, _oldState, newState) {
        if (tr.getMeta(AuthorTraceKey)) {
          return build(newState.doc);
        }
        if (!tr.docChanged) return prev;

        const options = source();
        if (!options.selfId) {
          lastSelfId = "";
          lastAgentIds = options.agentIds;
          return DecorationSet.empty;
        }
        // 主体信息发生变化时全量重算
        if (options.selfId !== lastSelfId || options.agentIds !== lastAgentIds) {
          return build(newState.doc);
        }

        // 常规编辑走增量路径：先映射既有装饰，再仅重算与修改区间重叠的块
        let mapped = prev.map(tr.mapping, tr.doc);
        const changedRanges = collectChangedRanges(tr);
        if (changedRanges.length === 0) return mapped;

        const docSize = tr.doc.content.size;
        if (docSize === 0) return DecorationSet.empty;

        const stale: Decoration[] = [];
        const fresh: Decoration[] = [];
        const visited = new Set<number>();

        for (let i = 0; i < changedRanges.length; i++) {
          const r = changedRanges[i]!;
          const from = Math.max(0, Math.min(docSize, r.from - 1));
          const to = Math.max(from, Math.min(docSize, r.to + 1));
          if (from === to) continue;
          tr.doc.nodesBetween(from, to, (node, pos) => {
            if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
            if (visited.has(pos)) return false;
            visited.add(pos);
            const end = pos + node.nodeSize;
            const existing = mapped.find(pos, end);
            for (let j = 0; j < existing.length; j++) {
              const d = existing[j]!;
              if (d.from >= pos && d.to <= end) stale.push(d);
            }
            const dec = buildBlockDecoration(node, pos, options);
            if (dec) fresh.push(dec);
            return false;
          });
        }

        if (stale.length > 0) mapped = mapped.remove(stale);
        if (fresh.length > 0) mapped = mapped.add(tr.doc, fresh);
        return mapped;
      },
    },
    props: {
      decorations(state) {
        return AuthorTraceKey.getState(state) ?? DecorationSet.empty;
      },
    },
  });
}

const NO_TRACE: AuthorTraceOptions = { selfId: "", agentIds: new Set<string>() };

export const AuthorTrace = Extension.create<{ source: () => AuthorTraceOptions }>({
  name: "authorTrace",

  addOptions() {
    return { source: () => NO_TRACE };
  },

  addProseMirrorPlugins() {
    return [authorTracePlugin(this.options.source)];
  },
});
