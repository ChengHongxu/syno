import { useCallback, useEffect, useRef } from "react";
import { loadEditorPane } from "../../editor/lazyEditorPane.ts";
import { callOp } from "../../lib/api.ts";
import { getCachedDocMeta, putCachedDocMeta, type DocMeta } from "../../lib/doc-cache.ts";
import { CollectionPane, RecordFullPage } from "./lazyPanels.ts";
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
        const n = nodes.find((x) => x.id === id);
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
        callOp<{ node: DocMeta }>(
          "node.get",
          { nodeId: id, includeDoc: false },
          token,
        )
          .then((data) => putCachedDocMeta(data.node))
          .catch(() => { prefetchedRef.current.delete(id); });
      }, 80);
    },
    [nodes, token, cancelNavHoverPrefetch],
  );

  useEffect(() => cancelNavHoverPrefetch, [cancelNavHoverPrefetch]);

  useEffect(() => {
    if (!activeNode || activeNode.type === "collection" || activeNode.type === "record") return;
    const idx = nodes.findIndex((n) => n.id === activeNode.id);
    if (idx < 0) return;
    const around = [nodes[idx - 1], nodes[idx + 1], nodes[idx - 2], nodes[idx + 2]]
      .filter((n): n is NavNode => !!n && n.type !== "collection" && n.type !== "record");

    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      for (const n of around) {
        callOp<{ node: DocMeta }>(
          "node.get",
          { nodeId: n.id, includeDoc: false },
          token,
        )
          .then((data) => { if (!cancelled) putCachedDocMeta(data.node); })
          .catch(() => {});
      }
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) {
      const h = ric(run, { timeout: 2000 });
      return () => { cancelled = true; window.cancelIdleCallback?.(h); };
    }
    const t = window.setTimeout(run, 800);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [activeNode, nodes, token]);

  return { onNavHoverPrefetch, cancelNavHoverPrefetch };
}
