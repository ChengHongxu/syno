/**
 * 内联数据库 / 链接数据库视图的运行期事件与上下文桥接。
 *
 * 刻意保持零静态依赖 collection/*，防止将集合代码拖进 EditorPane 的 openDocJs 预算。
 */
import type { Editor } from "@tiptap/core";

export const INLINE_DB_CREATE_EVENT = "syno:inline-db-create";
export const LINKED_DB_PICKER_EVENT = "syno:linked-db-picker";
export const SUBPAGE_CREATE_EVENT = "syno:subpage-create";
export const TEMPLATE_PICKER_EVENT = "syno:template-picker";

export interface InlineDbRangeRequest {
  from: number;
  to: number;
}

declare module "@tiptap/core" {
  interface EditorEvents {
    [INLINE_DB_CREATE_EVENT]: InlineDbRangeRequest;
    [LINKED_DB_PICKER_EVENT]: InlineDbRangeRequest;
    [SUBPAGE_CREATE_EVENT]: InlineDbRangeRequest;
    [TEMPLATE_PICKER_EVENT]: InlineDbRangeRequest;
  }
}

export function requestInlineDatabaseCreate(editor: Editor, req: InlineDbRangeRequest): void {
  editor.emit(INLINE_DB_CREATE_EVENT, req);
}

export function requestLinkedDatabasePicker(editor: Editor, req: InlineDbRangeRequest): void {
  editor.emit(LINKED_DB_PICKER_EVENT, req);
}

export function requestSubpageCreate(editor: Editor, req: InlineDbRangeRequest): void {
  editor.emit(SUBPAGE_CREATE_EVENT, req);
}

export function requestTemplatePicker(editor: Editor, req: InlineDbRangeRequest): void {
  editor.emit(TEMPLATE_PICKER_EVENT, req);
}

export interface InlineDbRuntimeContext {
  token: string;
  spaceId: string | null;
  nodeId?: string;
  onNavigateNode?: (nodeId: string) => void;
  onNodesChanged?: () => void;
}

const EMPTY_CTX: InlineDbRuntimeContext = {
  token: "",
  spaceId: null,
};

const ctxByEditor = new WeakMap<Editor, InlineDbRuntimeContext>();
let fallbackCtx: InlineDbRuntimeContext = EMPTY_CTX;
const listeners = new Set<() => void>();

export function updateInlineDbContext(editor: Editor | null, ctx: InlineDbRuntimeContext): void {
  fallbackCtx = ctx;
  if (editor) {
    ctxByEditor.set(editor, ctx);
  }
  for (const fn of listeners) fn();
}

export function clearInlineDbContext(editor: Editor | null): void {
  if (editor) {
    ctxByEditor.delete(editor);
  }
}

export function getInlineDbContext(editor: Editor | null): InlineDbRuntimeContext {
  if (editor) {
    const hit = ctxByEditor.get(editor);
    if (hit) return hit;
  }
  return fallbackCtx;
}

export function subscribeInlineDbContext(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
