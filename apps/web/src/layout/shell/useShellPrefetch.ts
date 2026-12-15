import { useCallback, useEffect, useRef } from "react";
import { loadEditorPane } from "../../editor/lazyEditorPane.ts";
import { getCachedDocMeta, putCachedDocMeta } from "../../lib/doc-cache.ts";
import { CollectionPane, RecordFullPage } from "./lazyPanels.ts";
import { fetchShellNodeBatch } from "./useShellDocIOState.ts";
import type { NavNode } from "./types.ts";

/**
 * 侧栏悬停预取（80ms 门槛）与空闲相邻文档元信息预取。
 */
export function useShellPrefetch(
  token: string,
  nodes: NavNode[],
  activeNode: NavNode | null,
) {
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const hoverTargetRef = useRef<string | null>(null);
  const prefetchedRef = useRef<Set<string>>(new Set());
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  useEffect(() => {
    prefetchedRef.current.clear();
  }, [token]);

  const cancelNavHoverPrefetch = useCallback(() => {
    if (hoverTimerRef.current !== undefined) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = undefined;
    hoverTargetRef.current = null;
  }, []);

  const onNavHoverPrefetch = useCallback(
    (e: { target: EventTarget | null }) => {
      const row = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("[data-node-id]");
      const id = row?.dataset.nodeId;
      if (!id || id === hoverTargetRef.current) return;
      cancelNavHoverPrefetch();
      hoverTargetRef.current = id;
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = undefined;
        const n = nodesRef.current.find((x) => x.id === id);
        if (!n) return;
        if (n.type === "collection") {
          void CollectionPane.preload().catch(() => {});
          return;
        }
        if (n.type === "record") {
          void RecordFullPage.preload().catch(() => {});
        }
        void loadEditorPane().catch(() => {});
        if (prefetchedRef.current.has(id) || getCachedDocMeta(id)) return;
        prefetchedRef.current.add(id);
        void fetchShellNodeBatch(token, [id])
          .then(({ nodes: [node] }) => { if (node && !getCachedDocMeta(node.id)) putCachedDocMeta(node); })
          .catch(() => { prefetchedRef.current.delete(id); });
      }, 80);
    },
    [token, cancelNavHoverPrefetch],
  );

  useEffect(() => cancelNavHoverPrefetch, [cancelNavHoverPrefetch]);

  const activeNodeId = activeNode?.id ?? null;
  const activeNodeType = activeNode?.type ?? null;
  const nodesLen = nodes.length;

  useEffect(() => {
    if (!activeNodeId || activeNodeType === "collection" || activeNodeType === "record") return;
    const list = nodesRef.current;
    const idx = list.findIndex((n) => n.id === activeNodeId);
    if (idx < 0) return;
    const around = [list[idx - 1], list[idx + 1], list[idx - 2], list[idx + 2]]
      .filter((n): n is NavNode => !!n && n.type !== "collection" && n.type !== "record");
    if (around.length === 0) return;

    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      const ids = around.map(({ id }) => id).filter((id) => !getCachedDocMeta(id) && !prefetchedRef.current.has(id));
      if (!ids.length) return;
      for (const id of ids) prefetchedRef.current.add(id);
      void fetchShellNodeBatch(token, ids)
        .then(({ nodes }) => {
          if (cancelled) return;
          for (const node of nodes) if (!getCachedDocMeta(node.id)) putCachedDocMeta(node);
        })
        .finally(() => { for (const id of ids) prefetchedRef.current.delete(id); })
        .catch(() => {});
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) {
      const h = ric(run, { timeout: 2000 });
      return () => { cancelled = true; window.cancelIdleCallback?.(h); };
    }
    const t = window.setTimeout(run, 800);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [activeNodeId, activeNodeType, nodesLen, token]);

  return { onNavHoverPrefetch, cancelNavHoverPrefetch };
}
