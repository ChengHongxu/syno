import { Extension } from "@tiptap/core";
import { Collaboration } from "@tiptap/extension-collaboration";
import {
  yCursorPlugin,
  yCursorPluginKey,
  yUndoPluginKey,
  type CursorUser,
} from "@tiptap/y-tiptap";
import type { DecorationAttrs } from "@tiptap/pm/view";
import * as Y from "yjs";
import { FRAGMENT } from "@syno/editor";

export { yCursorPluginKey };
export type CollabAwareness = Parameters<typeof yCursorPlugin>[0];

const HUMAN_CURSOR_TONES = 6;

export interface ResolvedCursorIdentity {
  displayName: string;
  kind: "agent" | "human";
  tone: string;
}

/**
 * 为协同光标生成稳定的低饱和色板桶号：
 * - Agent 独占 `"agent"`（映射至 `--agent` 深青绿体系）；
 * - 人类协作者按 principalId 确定性哈希到 `"0".."5"`（映射至 tokens.css 的低饱和色板，避开青绿）。
 */
export function resolveCursorTone(seed: string, kind: "agent" | "human"): string {
  if (kind === "agent") return "agent";
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return String((hash >>> 0) % HUMAN_CURSOR_TONES);
}

export function resolveCursorIdentity(
  awareness: CollabAwareness,
  user: CursorUser,
  clientId: number,
): ResolvedCursorIdentity {
  const rawState = awareness.getStates().get(clientId) as Record<string, unknown> | undefined;
  const rawKind = rawState?.["kind"] ?? user["kind"];
  const kind: "agent" | "human" = rawKind === "agent" ? "agent" : "human";
  const rawName =
    (typeof rawState?.["displayName"] === "string" && rawState["displayName"].trim()) ||
    (typeof user.name === "string" && user.name.trim()) ||
    (kind === "agent" ? "Agent" : "协作者");
  const seed =
    (typeof rawState?.["principalId"] === "string" && rawState["principalId"].trim()) ||
    (typeof user["principalId"] === "string" && String(user["principalId"]).trim()) ||
    rawName ||
    String(clientId);
  return {
    displayName: rawName,
    kind,
    tone: resolveCursorTone(seed, kind),
  };
}

/**
 * 构建远程协作光标 DOM（零行高偏移、纯 CSS token 配色、防 XSS 纯文本写入）。
 */
export function buildCollabCursorElement(identity: ResolvedCursorIdentity): HTMLElement {
  const cursor = document.createElement("span");
  cursor.className = "syno-collab-cursor";
  cursor.setAttribute("data-cursor-kind", identity.kind);
  cursor.setAttribute("data-cursor-tone", identity.tone);
  cursor.setAttribute("aria-hidden", "true");

  const flag = document.createElement("span");
  flag.className = "syno-collab-cursor-flag";
  flag.setAttribute("contenteditable", "false");

  if (identity.kind === "agent") {
    const badge = document.createElement("span");
    badge.className = "syno-collab-cursor-badge";
    badge.textContent = "Agent";
    flag.appendChild(badge);
  }

  const label = document.createElement("span");
  label.className = "syno-collab-cursor-name";
  label.textContent = identity.displayName;
  flag.appendChild(label);

  // 两侧零宽不换行空格防止 ProseMirror 折叠空行内 widget 或破坏相邻光标定位
  cursor.appendChild(document.createTextNode("\u2060"));
  cursor.appendChild(flag);
  cursor.appendChild(document.createTextNode("\u2060"));
  return cursor;
}

/**
 * 基于 `@tiptap/y-tiptap` 的 `yCursorPlugin` 创建实时多人 / Agent 协作光标插件：
 * - 自动广播本地选区相对位置到 Hocuspocus awareness；
 * - 渲染其他协作者与 Agent 的光标旗标及选区高亮。
 */
export function createCollabCursorPlugin(awareness: CollabAwareness) {
  return yCursorPlugin(awareness, {
    awarenessStateFilter: (currentClientId, userClientId, state) =>
      currentClientId !== userClientId && state["cursor"] != null,
    cursorBuilder: (user, clientId) =>
      buildCollabCursorElement(resolveCursorIdentity(awareness, user, clientId)),
    selectionBuilder: (user, clientId): DecorationAttrs => {
      const identity = resolveCursorIdentity(awareness, user, clientId);
      return {
        class: "syno-collab-selection",
        "data-cursor-kind": identity.kind,
        "data-cursor-tone": identity.tone,
      };
    },
  });
}

/** Tiptap Extension 封装，便于测试或声明式挂载协作光标插件 */
export function collabCursorExtension(awareness: CollabAwareness) {
  return Extension.create({
    name: "synoCollabCursor",
    addProseMirrorPlugins() {
      return [createCollabCursorPlugin(awareness)];
    },
  });
}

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
