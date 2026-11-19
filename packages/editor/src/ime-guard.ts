/**
 * IME（输入法）防护层。
 *
 * 问题：ProseMirror 的 inputRules 插件（Tiptap 的 StarterKit 自带）在
 * 中文/日文输入法拼音组合阶段会错误触发 —— 候选词里的 `#` 触发 heading，
 * `-` 触发 bulletList 等，导致结构突变。
 *
 * PM >= 1.19 在 view.composing 期间会跳过大多数 inputRules，但这是视图层的
 * 防护，测试和 SSR 场景里没有 view。这个扩展把组合状态写进 plugin state，
 * filterTransaction 里做显式拦截，让逻辑可在 Node.js 单元测试里验证。
 *
 * 只拦截"结构性变换"（节点类型改变、wrap/unwrap），不影响普通打字。
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Transaction } from "@tiptap/pm/state";
import { isRemoteChange } from "./remote-change.js";

export const ImeGuardKey = new PluginKey<boolean>("imeGuard");

/**
 * 判断一个事务是否应在组合期间被拦截。
 *
 * 导出为纯函数，不依赖 DOM 或 EditorView，便于单元测试。
 */
export function shouldBlockDuringComposition(tr: Transaction): boolean {
  // 无文档变化（光标、awareness）不拦截
  if (!tr.docChanged) return false;
  for (const step of tr.steps) {
    const json = step.toJSON() as Record<string, unknown>;
    // replaceAround：用于 list 包裹（bulletList/orderedList/taskList 创建）
    if (json["stepType"] === "replaceAround") return true;
    if (json["stepType"] === "replace") {
      const slice = json["slice"] as { content?: Array<{ type?: string }> } | undefined;
      const topType = slice?.content?.[0]?.type;
      // 顶层是节点类型（非 text/hardBreak）→ inputRule 触发了结构改写
      if (topType && topType !== "text" && topType !== "hardBreak") return true;
    }
  }
  return false;
}

/** 读取当前是否正处于 IME 组合阶段，可在 inputRule 的 shouldApply 里调用。 */
export function isComposing(state: import("@tiptap/pm/state").EditorState): boolean {
  return ImeGuardKey.getState(state) ?? false;
}

/**
 * ImeGuard 扩展。
 *
 * - 通过 compositionstart / compositionend DOM 事件把状态写进 plugin state。
 * - filterTransaction 在组合期间拦截结构性变换（inputRules 触发的类型改写）。
 * - 纯打字事务（文本插入/删除）不受影响。
 */
export const ImeGuard = Extension.create({
  name: "imeGuard",

  addProseMirrorPlugins() {
    let domComposing = false;
    return [
      new Plugin<boolean>({
        key: ImeGuardKey,

        state: {
          init: () => false,
          apply(tr, composing) {
            const meta = tr.getMeta(ImeGuardKey) as boolean | undefined;
            if (typeof meta === "boolean") return meta;
            return composing;
          },
        },

        // 通过捕获阶段同步记录真实浏览器组合状态，不在 compositionstart/end 内派发额外 tr，
        // 避免打断浏览器原生预编辑选区与 ProseMirror endComposition 落字。
        view(editorView) {
          const onStart = () => {
            domComposing = true;
          };
          const onEnd = () => {
            domComposing = false;
          };
          editorView.dom.addEventListener("compositionstart", onStart, true);
          editorView.dom.addEventListener("compositionend", onEnd, true);
          return {
            destroy() {
              domComposing = false;
              editorView.dom.removeEventListener("compositionstart", onStart, true);
              editorView.dom.removeEventListener("compositionend", onEnd, true);
            },
          };
        },

        filterTransaction(tr, state) {
          // 组合状态更新与远端 Yjs 同步绝不拦截
          if (tr.getMeta(ImeGuardKey) !== undefined) return true;
          if (isRemoteChange(tr)) return true;
          if (!domComposing && !ImeGuardKey.getState(state)) return true;
          return !shouldBlockDuringComposition(tr);
        },
      }),
    ];
  },
});
