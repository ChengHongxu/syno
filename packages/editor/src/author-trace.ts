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
import { Plugin, PluginKey } from "@tiptap/pm/state";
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

/**
 * 纯函数形式，测试直接用它。Extension 只是把它包一层给编辑器用。
 *
 * 传入取值函数而不是值：编辑器只在挂载时建一次插件，而主体信息是异步取到的。
 * 取到后由调用方 dispatch 一个带 AuthorTraceKey meta 的空事务触发重算。
 */
export function authorTracePlugin(source: () => AuthorTraceOptions): Plugin<DecorationSet> {
  const build = (doc: Parameters<typeof DecorationSet.create>[0]): DecorationSet => {
      const options = source();
      if (!options.selfId) return DecorationSet.empty;
      const decorations: Decoration[] = [];
      doc.descendants((node, pos) => {
        if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
        const owner = inkOwner(node);
        if (!owner || owner === options.selfId) return false;
        if (options.agentIds.has(owner)) {
          // is-agent：Agent 的笔迹；is-agent-pending：还没被人类碰过 ——
          // 后者叠加 wash 底色，人类下次编辑该块时 lastEdit 换成自己，wash 退去。
          const pending = (node.attrs[BLOCK_LAST_EDIT] as string | null) === owner;
          decorations.push(
            Decoration.node(pos, pos + node.nodeSize, {
              class: pending ? "is-agent is-agent-pending" : "is-agent",
            }),
          );
        } else {
          decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: "is-other-human" }));
        }
        return false;
      });
      return DecorationSet.create(doc, decorations);
    };

  return new Plugin<DecorationSet>({
    key: AuthorTraceKey,
    state: {
      init: (_, state) => build(state.doc),
      apply(tr, prev) {
        return tr.docChanged || tr.getMeta(AuthorTraceKey) ? build(tr.doc) : prev;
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
