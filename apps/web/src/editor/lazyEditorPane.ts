import { lazy } from "react";

export type EditorPaneComponent = typeof import("./EditorPane.tsx").default;

let editorPaneModule: EditorPaneComponent | null = null;
let editorPaneLoading: Promise<EditorPaneComponent> | null = null;

/** 返回已缓存的 EditorPane 模块（未加载时为 null） */
export function getLoadedEditorPane(): EditorPaneComponent | null {
  return editorPaneModule;
}

/**
 * 共享的 EditorPane 动态加载入口：
 * Shell、RecordPeek、RecordFullPage 共用同一份动态 import Promise，
 * 既避免 EditorPane ↔ CollectionPane 循环静态依赖，也不重复拉取 chunk。
 */
export function loadEditorPane(): Promise<EditorPaneComponent> {
  if (editorPaneModule) return Promise.resolve(editorPaneModule);
  editorPaneLoading ??= import("./EditorPane.tsx")
    .then((m) => {
      editorPaneModule = m.default;
      return m.default;
    })
    .catch((err: unknown) => {
      editorPaneLoading = null;
      throw err;
    });
  return editorPaneLoading;
}

/** 供 RecordPeek / RecordFullPage 嵌入使用的 React.lazy 包装 */
export const LazyEditorPane = lazy(() =>
  loadEditorPane().then((Comp) => ({ default: Comp })),
);
