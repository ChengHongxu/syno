import { Collaboration } from "@tiptap/extension-collaboration";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { FRAGMENT } from "@syno/editor";

type StackItemListener = (...args: unknown[]) => void;

type UndoManagerWithRuntime = Y.UndoManager & {
  restore?: () => void;
  _observers?: Map<string, Set<StackItemListener>>;
};

/**
 * 在 `@tiptap/extension-collaboration@3.33.1` 之上加固 `yUndoPlugin` 的视图生命周期：
 *
 * 1. 上游 `spec.view` 在 `destroy()` 时只把 `hasUndoManSelf = trackedOrigins.has(um)` 存进
 *    `um.restore`。若视图销毁前 `um.destroy()` 曾被触发（如 StrictMode 卸载或重复销毁），
 *    `hasUndoManSelf` 会被记录为 `false`，重挂后 `afterTransaction` 被重新挂回（撤销仍可用），
 *    但 `um` 自身再也不会回到 `trackedOrigins`（导致 undo 事务不被追踪、`redoStack` 恒空）。
 * 2. 上游 `um.restore()` 会恢复旧的 `_observers` Map，随后又调一次 `originalUndoPluginView(view)`
 *    再注册一条新的 `stack-item-added` 监听；每次 `EditorContent` / `BubbleMenu` 调
 *    `registerPlugin` / `unregisterPlugin` 都会累积重复监听，同时丢失 `doc.on("destroy", um.destroy)`。
 *
 * 视图挂接前先执行挂起的 `um.restore()` 并记录当前插件新增的 `stack-item-added` 监听以便销毁时
 * 精准摘除；活跃态确保 `um` 自身在 `trackedOrigins` 中且 `afterTransaction` / `destroy` 监听已挂接
 * （`ObservableV2.on` 基于 Set，幂等），真实卸载时仍交由上游 `view.destroy()` 彻底解绑。
 */
const SynoCollaboration = Collaboration.extend({
  addProseMirrorPlugins() {
    const plugins = this.parent?.() ?? [];
    const undoPlugin = plugins.find((plugin) => plugin.spec.key === yUndoPluginKey);
    const parentView = undoPlugin?.spec.view;
    if (undoPlugin && parentView) {
      undoPlugin.spec.view = (view) => {
        const undoState = yUndoPluginKey.getState(view.state) as
          | { undoManager?: UndoManagerWithRuntime }
          | undefined;
        const undoManager = undoState?.undoManager;

        if (undoManager?.restore) {
          undoManager.restore();
          undoManager.restore = () => {};
        }

        const prevStackListeners = new Set(
          undoManager?._observers?.get("stack-item-added") ?? [],
        );

        const viewRet = parentView(view);

        let ownStackListeners: StackItemListener[] = [];
        if (undoManager) {
          const currentStackListeners = undoManager._observers?.get("stack-item-added");
          ownStackListeners = currentStackListeners
            ? [...currentStackListeners].filter((fn) => !prevStackListeners.has(fn))
            : [];

          undoManager.trackedOrigins.add(undoManager);
          undoManager.doc.on("afterTransaction", undoManager.afterTransactionHandler);
          undoManager.doc.on("destroy", undoManager.destroy);
        }

        return {
          ...(viewRet?.update ? { update: viewRet.update.bind(viewRet) } : {}),
          destroy: () => {
            if (undoManager && ownStackListeners.length > 0) {
              for (const fn of ownStackListeners) {
                undoManager.off("stack-item-added", fn as never);
              }
              ownStackListeners = [];
            }
            viewRet?.destroy?.();
          },
        };
      };
    }
    return plugins;
  },
});

/**
 * 把协作扩展绑到与服务端约定的 fragment 上。
 *
 * 服务端（treeToYDoc）把块树写进名为 `content` 的 Y.XmlFragment，
 * 而 Collaboration 的默认字段名是 `default`。两端名字不一致时，
 * 客户端看到的永远是空文档，服务端投影回块树时也会把正文读成空 ——
 * 表现为「打开任何文档都只有标题」。字段名必须显式对齐，不能靠默认值。
 */
export function collaborationField(ydoc: Y.Doc) {
  return SynoCollaboration.configure({ document: ydoc, field: FRAGMENT });
}
