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
import { BLOCK_AUTHOR, BLOCK_NODE_TYPES } from "./extensions.js";

export const AuthorTraceKey = new PluginKey<DecorationSet>("authorTrace");

export interface AuthorTraceOptions {
  /** 当前用户的 principal id。空字符串表示还没取到，此时不做任何标记。 */
  selfId: string;
  /** agent 类型主体的 id 集合 */
  agentIds: ReadonlySet<string>;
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
        const author = node.attrs[BLOCK_AUTHOR] as string | null;
        if (!author || author === options.selfId) return false;
        const cls = options.agentIds.has(author) ? "is-agent" : "is-other-human";
        decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: cls }));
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
