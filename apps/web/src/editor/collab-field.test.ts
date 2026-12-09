/**
 * 回归：协作扩展必须读服务端写入的 fragment。
 *
 * 字段名不一致不会报错，只会让所有文档打开时正文为空，
 * 所以这里直接断言配置值，而不是依赖浏览器里的表现。
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { Editor, type AnyExtension } from "@tiptap/core";
import { Collaboration } from "@tiptap/extension-collaboration";
import { Plugin, PluginKey, type EditorState, type PluginView, type Transaction } from "@tiptap/pm/state";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { FRAGMENT, synoExtensions } from "@syno/editor";
import {
  collaborationField,
  createCollabCursorPlugin,
  resolveCursorIdentity,
  resolveCursorTone,
  yCursorPluginKey,
  type CollabAwareness,
} from "./collab-field.ts";

type UndoManagerInspect = Y.UndoManager & {
  _observers: Map<string, Set<unknown>>;
  doc: Y.Doc & { _observers: Map<string, Set<unknown>> };
};

/**
 * 最小无头 EditorView 桩，复现 prosemirror-view 的 updatePluginViews 生命周期：
 * - state.plugins 引用变化时（如 EditorContent/BubbleMenu 调 registerPlugin/unregisterPlugin）
 *   会先 destroy 所有旧 pluginView，再对每个 plugin 重新执行 spec.view(view)。
 * - 每次 dispatch 驱动 ySyncPlugin.view.update 把 ProseMirror 变更写进 Yjs。
 */
function seedParagraph(ydoc: Y.Doc, blockId = "blk-seed-1") {
  const frag = ydoc.getXmlFragment(FRAGMENT);
  const p = new Y.XmlElement("paragraph");
  p.setAttribute("blockId", blockId);
  frag.insert(0, [p]);
}

function createCollabHarness(ydoc: Y.Doc, collabExt: AnyExtension) {
  if (ydoc.getXmlFragment(FRAGMENT).length === 0) {
    seedParagraph(ydoc);
  }
  const editor = new Editor({
    element: null,
    injectCSS: false,
    enablePasteRules: false,
    content: { type: "doc", content: [{ type: "paragraph" }] },
    extensions: [...synoExtensions({ collaborative: true }), collabExt],
  });

  let pluginViews: PluginView[] = [];
  const destroyPluginViews = () => {
    for (const pv of pluginViews) {
      pv.destroy?.();
    }
    pluginViews = [];
  };

  const view = {
    state: editor.state as EditorState,
    isDestroyed: false,
    dom: {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelectorAll: () => [],
    },
    hasFocus: () => false,
    dispatch(tr: Transaction) {
      (editor as unknown as { dispatchTransaction: (t: Transaction) => void }).dispatchTransaction(tr);
    },
    updateState(nextState: EditorState) {
      const prevState = this.state;
      this.state = nextState;
      this.updatePluginViews(prevState);
    },
    updatePluginViews(prevState?: EditorState) {
      if (!prevState || prevState.plugins !== this.state.plugins) {
        destroyPluginViews();
        for (const plugin of this.state.plugins) {
          if (plugin.spec.view) {
            pluginViews.push(plugin.spec.view(this as never));
          }
        }
      } else {
        for (const pv of pluginViews) {
          pv.update?.(this as never, prevState);
        }
      }
    },
    destroy() {
      destroyPluginViews();
      this.isDestroyed = true;
    },
  };

  (editor as unknown as { editorView: typeof view }).editorView = view;
  const newState = editor.state.reconfigure({ plugins: editor.extensionManager.plugins });
  view.updateState(newState);
  editor.emit("create", { editor });

  const getUndoManager = () => {
    const undoState = yUndoPluginKey.getState(editor.state) as
      | { undoManager: UndoManagerInspect }
      | undefined;
    assert.ok(undoState?.undoManager, "应挂载 yUndoPlugin 的 UndoManager");
    return undoState.undoManager;
  };

  const insertText = (text: string) => {
    const pos = Math.max(1, editor.state.doc.content.size - 1);
    editor.view.dispatch(editor.state.tr.insertText(text, pos));
  };

  const getText = () => editor.state.doc.textContent;

  return { editor, view, getUndoManager, insertText, getText };
}

test("协作扩展绑定的字段名与服务端一致", () => {
  const ext = collaborationField(new Y.Doc());
  assert.equal(ext.options.field, FRAGMENT);
  assert.notEqual(FRAGMENT, "default", "服务端字段名不能与客户端默认值碰巧相同，否则这条测试失去意义");
});

test("协作模式下 StarterKit 禁用本地 undoRedo，非协作模式保留", () => {
  const collabStarter = synoExtensions({ collaborative: true }).find((e) => e.name === "starterKit");
  assert.ok(collabStarter, "synoExtensions 应包含 starterKit");
  assert.equal((collabStarter as { options?: { undoRedo?: unknown } }).options?.undoRedo, false);

  const localStarter = synoExtensions().find((e) => e.name === "starterKit");
  assert.ok(localStarter, "synoExtensions 默认应包含 starterKit");
  assert.notEqual((localStarter as { options?: { undoRedo?: unknown } }).options?.undoRedo, false);
});

test("回归复现：原版 Collaboration 在 StrictMode 提前触发 ydoc.destroy + registerPlugin 重挂后 redo 失效，collaborationField 修复后 undo 与 redo 均正常", () => {
  // 1) 对照组：原版 @tiptap/extension-collaboration 在 ydoc.destroy() + registerPlugin 重建视图后复现线上缺陷
  const brokenDoc = new Y.Doc();
  const broken = createCollabHarness(
    brokenDoc,
    Collaboration.configure({ document: brokenDoc, field: FRAGMENT }),
  );
  // 模拟 React StrictMode 清理同步触发 ydoc.destroy()，随后 EditorContent/BubbleMenu 调 registerPlugin 重挂视图
  brokenDoc.destroy();
  broken.editor.registerPlugin(new Plugin({ key: new PluginKey("strict-repro") }));

  const brokenUm = broken.getUndoManager();
  assert.equal(brokenUm.trackedOrigins.has(brokenUm), false, "原版缺陷复现：undoManager 自身从 trackedOrigins 丢失");
  broken.insertText("协作重做回归");
  assert.equal(broken.getText(), "协作重做回归");
  assert.equal(broken.editor.commands.undo(), true);
  assert.equal(broken.getText(), "");
  assert.equal(brokenUm.redoStack.length, 0, "原版缺陷复现：undo 后 redoStack 为空");
  assert.equal(broken.editor.commands.redo(), false, "原版缺陷复现：redo 必然失败");
  broken.editor.destroy();

  // 2) 修复组：collaborationField 在同样序列下恢复 trackedOrigins，undo 与 redo 均成功且不触发 TipTap undoRedo 警告
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const fixedDoc = new Y.Doc();
    const fixed = createCollabHarness(fixedDoc, collaborationField(fixedDoc));
    fixedDoc.destroy();
    fixed.editor.registerPlugin(new Plugin({ key: new PluginKey("strict-fixed") }));

    const um = fixed.getUndoManager();
    assert.equal(um.trackedOrigins.has(um), true, "修复后活跃视图的 trackedOrigins 必须包含 undoManager 自身");

    fixed.insertText("协作重做通过");
    assert.equal(fixed.getText(), "协作重做通过");

    assert.equal(fixed.editor.commands.undo(), true, "undo 应成功回退文本");
    assert.equal(fixed.getText(), "", "undo 后正文应回到空");
    assert.ok(um.redoStack.length > 0, "undo 后 redoStack.length 必须大于 0");

    assert.equal(fixed.editor.commands.redo(), true, "redo 应成功恢复文本");
    assert.equal(fixed.getText(), "协作重做通过", "redo 后正文应恢复为原文本");

    fixed.editor.destroy();
  } finally {
    console.warn = origWarn;
  }
  assert.equal(
    warnings.some((w) => w.includes("undoRedo") || w.includes("extension-undo-redo")),
    false,
    `不应出现 TipTap undoRedo 冲突警告，实际收到: ${warnings.join("; ")}`,
  );
});

test("fresh mount 与多次 registerPlugin/unregisterPlugin 视图重建下 undo/redo 稳定、不累积监听且真实销毁零泄漏", () => {
  const ydoc = new Y.Doc();
  const harness = createCollabHarness(ydoc, collaborationField(ydoc));
  const um = harness.getUndoManager();

  // 附加一条外部观察者，验证视图重建不丢外部监听也不复制插件内部监听
  let externalAddedCount = 0;
  const externalListener = () => {
    externalAddedCount += 1;
  };
  um.on("stack-item-added", externalListener);

  // 模拟 EditorContent + BubbleMenu 多次动态注册/注销插件引发的视图销毁与重挂
  const p1 = new PluginKey("dynamic-1");
  const p2 = new PluginKey("dynamic-2");
  harness.editor.registerPlugin(new Plugin({ key: p1 }));
  harness.editor.registerPlugin(new Plugin({ key: p2 }));
  harness.editor.unregisterPlugin(p2);
  harness.editor.registerPlugin(new Plugin({ key: p2 }));
  harness.editor.unregisterPlugin(p1);

  assert.equal(um.trackedOrigins.has(um), true);
  assert.equal(
    um._observers.get("stack-item-added")?.size,
    2,
    "stack-item-added 监听应仅有 1 条插件内部监听 + 1 条外部监听，不得随重建累积",
  );

  // 连续写入两步（中间截断捕获窗口）验证多步 undo / redo
  harness.insertText("第一段");
  um.stopCapturing();
  harness.insertText("第二段");
  assert.equal(harness.getText(), "第一段第二段");
  assert.ok(externalAddedCount >= 2, "外部 stack-item-added 监听应在视图重建后保持触发");

  assert.equal(harness.editor.commands.undo(), true);
  assert.equal(harness.getText(), "第一段");
  assert.equal(um.redoStack.length, 1);

  assert.equal(harness.editor.commands.undo(), true);
  assert.equal(harness.getText(), "");
  assert.equal(um.redoStack.length, 2);

  assert.equal(harness.editor.commands.redo(), true);
  assert.equal(harness.getText(), "第一段");

  assert.equal(harness.editor.commands.redo(), true);
  assert.equal(harness.getText(), "第一段第二段");

  // 真实卸载：editor.destroy() 必须彻底解绑 Y.Doc 上的 afterTransaction / destroy 监听
  harness.editor.destroy();
  assert.equal(
    um.doc._observers.get("afterTransaction")?.has(um.afterTransactionHandler) ?? false,
    false,
    "真实卸载后不得在 Y.Doc 上残留 UndoManager.afterTransactionHandler",
  );
  assert.equal(
    um.doc._observers.get("destroy")?.has(um.destroy) ?? false,
    false,
    "真实卸载后不得在 Y.Doc 上残留 UndoManager.destroy",
  );
  assert.equal(um._observers.size, 0, "真实卸载后 UndoManager._observers 应清空");

  ydoc.destroy();
});

test("协同光标色板与身份解析：Agent 独占 agent 令牌，人类协作者稳定映射到 0..5", () => {
  assert.equal(resolveCursorTone("agent-123", "agent"), "agent");
  const t1 = resolveCursorTone("human-alice", "human");
  const t2 = resolveCursorTone("human-alice", "human");
  assert.equal(t1, t2);
  assert.ok(["0", "1", "2", "3", "4", "5"].includes(t1));

  const states = new Map<number, Record<string, unknown>>([
    [10, { principalId: "p-ag", kind: "agent", displayName: "架构助手" }],
    [11, { principalId: "p-hu", kind: "human", displayName: "李明" }],
  ]);
  const fakeAwareness = {
    clientID: 1,
    getStates: () => states,
    getLocalState: () => null,
    setLocalState: () => {},
    setLocalStateField: () => {},
    on: () => {},
    off: () => {},
  } as unknown as CollabAwareness;

  const agentId = resolveCursorIdentity(fakeAwareness, { name: "fallback", color: "#000000" }, 10);
  assert.deepEqual(agentId, { displayName: "架构助手", kind: "agent", tone: "agent" });

  const humanId = resolveCursorIdentity(fakeAwareness, { name: "fallback", color: "#000000" }, 11);
  assert.equal(humanId.displayName, "李明");
  assert.equal(humanId.kind, "human");
  assert.ok(["0", "1", "2", "3", "4", "5"].includes(humanId.tone));

  // 可正常注册与注销协同光标插件且不影响协作文档实例
  const ydoc = new Y.Doc();
  const harness = createCollabHarness(ydoc, collaborationField(ydoc));
  const cursorPlugin = createCollabCursorPlugin(fakeAwareness);
  harness.editor.registerPlugin(cursorPlugin);
  assert.ok(yCursorPluginKey.getState(harness.editor.state));
  harness.editor.unregisterPlugin(yCursorPluginKey);
  harness.editor.destroy();
  ydoc.destroy();
});
