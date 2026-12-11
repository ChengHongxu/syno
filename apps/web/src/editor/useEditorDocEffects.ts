/**
 * 编辑器文档衍生状态与副作用 Hook：
 * - 正文防抖版本号（docVersion）、字数统计、目录大纲与块信任统计；
 * - 内联数据库 / 图片 / 同步嵌入块运行时上下文同步；
 * - 跨文档块聚焦、URL #block-<id> 锚点跳转与行内评论锚点高亮/清除/滚动。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  BLOCK_LAST_EDIT,
  BLOCK_NODE_TYPES,
  BLOCK_PROVENANCE,
  inkOwner,
  type AuthorTraceOptions,
} from "@syno/editor";
import type { EditorHeadingItem } from "./headings.ts";
import type { ProvenanceInfo } from "./provenanceTypes.ts";
import {
  clearInlineDbContext,
  updateInlineDbContext,
} from "./blocks/inlineDatabaseRuntime.ts";
import { updateImageRuntimeContext } from "./blocks/imageUpload.ts";
import { updateEmbedRuntimeContext } from "./nodelink/EmbedBlockView.tsx";
import {
  consumePendingBlockFocus,
  scrollToAndFlashBlock,
  setPendingBlockFocus,
} from "./nodelink/NodeLink.tsx";

export interface UseEditorDocEffectsOptions {
  editor: Editor | null;
  nodeId: string;
  spaceId: string | null;
  token: string;
  isLocked: boolean;
  bodyRef: React.RefObject<HTMLDivElement | null>;
  traceRef: React.RefObject<AuthorTraceOptions>;
  traceVersion: number;
  activeCommentId: string | null;
  removeCommentSignal: { commentId: string; seq: number } | null;
  focusCommentSignal: { commentId: string; blockId: string | null; seq: number } | null;
  onWordCountChange?: (count: number) => void;
  onOpenNode?: (nodeId: string) => void;
  onNodesChanged?: () => void;
}

export function useEditorDocEffects({
  editor,
  nodeId,
  spaceId,
  token,
  isLocked,
  bodyRef,
  traceRef,
  traceVersion,
  activeCommentId,
  removeCommentSignal,
  focusCommentSignal,
  onWordCountChange,
  onOpenNode,
  onNodesChanged,
}: UseEditorDocEffectsOptions) {
  const [docVersion, setDocVersion] = useState(0);
  const flashedHashRef = useRef<string>("");
  const lastWordCountRef = useRef<number | null>(null);
  const hasActiveCommentMarkRef = useRef(false);

  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const onWordCountChangeRef = useRef(onWordCountChange);
  onWordCountChangeRef.current = onWordCountChange;
  const onOpenNodeRef = useRef(onOpenNode);
  onOpenNodeRef.current = onOpenNode;
  const onNodesChangedRef = useRef(onNodesChanged);
  onNodesChangedRef.current = onNodesChanged;

  useEffect(() => {
    flashedHashRef.current = "";
    lastWordCountRef.current = null;
    hasActiveCommentMarkRef.current = false;
  }, [nodeId]);

  useEffect(() => {
    if (!editor) return;
    updateInlineDbContext(editor, {
      token,
      spaceId,
      nodeId,
      onNavigateNode: (targetId) => onOpenNodeRef.current?.(targetId),
      onNodesChanged: () => onNodesChangedRef.current?.(),
    });
    return () => clearInlineDbContext(editor);
  }, [editor, token, spaceId, nodeId]);

  useEffect(() => {
    updateImageRuntimeContext({ token });
  }, [token]);

  useEffect(() => {
    updateEmbedRuntimeContext({
      token,
      version: docVersion,
      onJump: (targetNodeId, targetBlockId) => {
        if (targetNodeId === nodeIdRef.current) {
          if (targetBlockId) scrollToAndFlashBlock(bodyRef.current, targetBlockId);
          return;
        }
        if (targetBlockId) setPendingBlockFocus(targetNodeId, targetBlockId);
        onOpenNodeRef.current?.(targetNodeId);
      },
    });
  }, [token, docVersion, bodyRef]);

  // 跨文档块引用跳转高亮
  useEffect(() => {
    const targetBlock = consumePendingBlockFocus(nodeId);
    if (!targetBlock) return;
    if (scrollToAndFlashBlock(bodyRef.current, targetBlock)) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries++;
      if (scrollToAndFlashBlock(bodyRef.current, targetBlock) || tries >= 20) {
        window.clearInterval(timer);
      }
    }, 120);
    return () => window.clearInterval(timer);
  }, [nodeId, docVersion, bodyRef]);

  // URL 锚点 #block-<blockId> 滚动高亮
  useEffect(() => {
    const parseHashBlockId = (): string | null => {
      const m = /^#block-(.+)$/.exec(window.location.hash);
      return m?.[1] ? decodeURIComponent(m[1]) : null;
    };
    const tryFocusHash = (force = false) => {
      const targetBlock = parseHashBlockId();
      if (!targetBlock) return undefined;
      const key = `${nodeId}:${targetBlock}`;
      if (!force && flashedHashRef.current === key) return undefined;
      if (scrollToAndFlashBlock(bodyRef.current, targetBlock)) {
        flashedHashRef.current = key;
        return undefined;
      }
      let tries = 0;
      const timer = window.setInterval(() => {
        tries++;
        if (scrollToAndFlashBlock(bodyRef.current, targetBlock)) {
          flashedHashRef.current = key;
          window.clearInterval(timer);
        } else if (tries >= 20) {
          window.clearInterval(timer);
        }
      }, 120);
      return () => window.clearInterval(timer);
    };

    const cleanupInit = tryFocusHash(false);
    let cleanupChange: (() => void) | undefined;
    const onHashChange = () => {
      cleanupChange?.();
      cleanupChange = tryFocusHash(true);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      cleanupInit?.();
      cleanupChange?.();
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [nodeId, docVersion, bodyRef]);

  // 正文变更防抖版号（首次同步非空正文立即触发一次）
  useEffect(() => {
    if (!editor) return;
    let timer: number | null = null;
    let flushedInitial = false;
    const sync = () => {
      if (!flushedInitial && editor.state.doc.content.size > 2) {
        flushedInitial = true;
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        setDocVersion((v) => v + 1);
        return;
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        setDocVersion((v) => v + 1);
      }, 300);
    };
    editor.on("update", sync);
    return () => {
      editor.off("update", sync);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [editor]);

  // 锁定态 ↔ 编辑态
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable === !isLocked) return;
    editor.setEditable(!isLocked);
    if (isLocked) (document.activeElement as HTMLElement | null)?.blur?.();
  }, [editor, isLocked]);

  // 字数统计（350ms 防抖 + 值变化守卫）
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const timer = window.setTimeout(() => {
      if (editor.isDestroyed) return;
      const text = editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", " ");
      const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
      const words = (
        text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, " ").match(/[A-Za-z0-9][\w'-]*/g) ?? []
      ).length;
      const nextCount = cjk + words;
      if (nextCount !== lastWordCountRef.current) {
        lastWordCountRef.current = nextCount;
        onWordCountChangeRef.current?.(nextCount);
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [editor, docVersion]);

  // 行内评论高亮、删除与滚动定位：无激活评论且此前未高亮时跳过全 DOM 查询
  useEffect(() => {
    if (activeCommentId === null && !hasActiveCommentMarkRef.current) return;
    const root = bodyRef.current;
    if (!root) return;
    let anyActive = false;
    for (const el of root.querySelectorAll<HTMLElement>("[data-comment-id]")) {
      const id = el.getAttribute("data-comment-id");
      if (activeCommentId && id === activeCommentId) {
        el.setAttribute("data-comment-active", "true");
        anyActive = true;
      } else {
        el.removeAttribute("data-comment-active");
      }
    }
    hasActiveCommentMarkRef.current = anyActive;
  }, [activeCommentId, docVersion, bodyRef]);

  useEffect(() => {
    if (!removeCommentSignal || !editor || editor.isDestroyed) return;
    editor.commands.unsetCommentMark(removeCommentSignal.commentId);
  }, [removeCommentSignal, editor]);

  useEffect(() => {
    if (!focusCommentSignal || !bodyRef.current) return;
    const { commentId, blockId } = focusCommentSignal;
    let matched: HTMLElement | null = null;
    for (const el of bodyRef.current.querySelectorAll<HTMLElement>("[data-comment-id]")) {
      if (el.getAttribute("data-comment-id") === commentId) {
        matched = el;
        break;
      }
    }
    if (matched) matched.scrollIntoView({ behavior: "smooth", block: "center" });
    else if (blockId) scrollToAndFlashBlock(bodyRef.current, blockId);
  }, [focusCommentSignal, bodyRef]);

  const docDerived = useMemo(() => {
    void docVersion;
    void traceVersion;
    if (!editor || editor.isDestroyed) {
      return {
        headings: [] as EditorHeadingItem[],
        hasTableInDoc: false,
        blockTrustStats: { totalBlocks: 0, pendingAgentBlocks: 0, evidenceBlockCount: 0 },
      };
    }
    const headings: EditorHeadingItem[] = [];
    let headingIdx = 0;
    let hasTableInDoc = false;
    let totalBlocks = 0;
    let pendingAgentBlocks = 0;
    let evidenceBlockCount = 0;
    const { agentIds } = traceRef.current;
    const doc = editor.state.doc;

    doc.descendants((node, pos, parent) => {
      if (parent === doc && BLOCK_NODE_TYPES.has(node.type.name)) {
        totalBlocks += 1;
        const owner = inkOwner(node);
        if (owner && agentIds.has(owner) && (node.attrs[BLOCK_LAST_EDIT] as string | null) === owner) {
          pendingAgentBlocks += 1;
        }
        const prov = node.attrs[BLOCK_PROVENANCE] as ProvenanceInfo | null | undefined;
        if (prov && typeof prov === "object" && (prov.source || prov.tool || prov.rationale)) {
          evidenceBlockCount += 1;
        }
      }
      if (node.type.name === "heading") {
        const text = node.textContent.trim();
        const rawLevel = Number(node.attrs["level"] ?? 2);
        const level: 1 | 2 | 3 = rawLevel === 1 ? 1 : rawLevel === 3 ? 3 : 2;
        const blockId =
          typeof node.attrs["blockId"] === "string" && node.attrs["blockId"].trim()
            ? (node.attrs["blockId"] as string).trim()
            : null;
        if (text) {
          headings.push({
            key: blockId ?? `h-${headingIdx}-${pos}`,
            blockId,
            level,
            text,
            pos,
          });
        }
        headingIdx += 1;
        return false;
      }
      if (node.type.name === "table") hasTableInDoc = true;
      if (node.isText || node.type.name === "codeBlock") return false;
      return true;
    });

    return {
      headings,
      hasTableInDoc,
      blockTrustStats: { totalBlocks, pendingAgentBlocks, evidenceBlockCount },
    };
  }, [editor, docVersion, traceVersion, traceRef]);

  return { docVersion, ...docDerived };
}
