/**
 * 同步嵌入块（Transclusion）前端渲染视图 + 源文档块读取短时缓存。
 */
import { lazy, Suspense, useEffect, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import {
  fetchNodeDocPreview,
  getEmbedRuntimeContext,
  invalidateNodePreviewCache,
  subscribeEmbedRuntimeContext,
  type NodeDocPreview,
} from "./embedRuntime.ts";
import styles from "./LinkGraph.module.css";

const EmbedBlockContent = lazy(() =>
  import("./EmbedBlockContent.tsx").then((m) => ({ default: m.EmbedBlockContent })),
);

function formatSyncFreshness(fetchedAt: number | null, updatedAt?: string): string {
  if (!fetchedAt) return "";
  const time = new Date(fetchedAt);
  const hh = String(time.getHours()).padStart(2, "0");
  const mm = String(time.getMinutes()).padStart(2, "0");
  if (updatedAt) {
    const upd = new Date(updatedAt);
    if (!Number.isNaN(upd.getTime())) {
      const diffMin = Math.max(0, Math.floor((Date.now() - upd.getTime()) / 60_000));
      if (diffMin < 1) return "刚刚同步";
      if (diffMin < 60) return `已同步 · 源块 ${diffMin} 分钟前更新`;
    }
  }
  return `已同步 · ${hh}:${mm}`;
}

export function EmbedBlockView({ node, selected }: NodeViewProps) {
  const targetNodeId = String(node.attrs["targetNodeId"] ?? "");
  const targetBlockId = String(node.attrs["targetBlockId"] ?? "");
  const [, setTick] = useState(0);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [preview, setPreview] = useState<NodeDocPreview | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "missing">("loading");

  useEffect(() => subscribeEmbedRuntimeContext(() => setTick((t) => t + 1)), []);

  const { token, onJump, version } = getEmbedRuntimeContext();

  useEffect(() => {
    if (!targetNodeId || !targetBlockId || !token) {
      setStatus("missing");
      return;
    }
    let cancelled = false;
    setStatus((prev) => (prev === "ready" ? prev : "loading"));
    fetchNodeDocPreview(targetNodeId, token)
      .then((next) => {
        if (cancelled) return;
        if (!next.doc || !next.doc.blocks[targetBlockId]) {
          setStatus("missing");
          setPreview(null);
        } else {
          setStatus("ready");
          setPreview(next);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus("missing");
          setPreview(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [targetNodeId, targetBlockId, token, version, refreshSeq]);

  const freshness = formatSyncFreshness(preview?.fetchedAt ?? null, preview?.updatedAt);

  return (
    <NodeViewWrapper
      className={styles.embedCard}
      data-type="embed-block"
      data-target-node-id={targetNodeId}
      data-target-block-id={targetBlockId}
      data-selected={selected || undefined}
      contentEditable={false}
    >
      <div className={styles.embedHeader}>
        <div className={styles.embedHeaderLeft}>
          <span className={styles.embedBadge}>同步嵌入</span>
          <span className={styles.embedSourceTitle} title={preview?.title || "源页面"}>
            {preview?.title || "源页面"}
          </span>
          {freshness && (
            <span className={styles.embedFreshness} data-testid="embed-freshness">
              <span className={styles.embedFreshDot} aria-hidden="true" />
              {freshness}
            </span>
          )}
        </div>
        <div className={styles.embedHeaderActions}>
          <button
            type="button"
            className={styles.embedRefreshBtn}
            title="立即刷新源块内容"
            aria-label="刷新源块内容"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (targetNodeId) {
                invalidateNodePreviewCache(targetNodeId);
                setRefreshSeq((n) => n + 1);
              }
            }}
          >
            刷新
          </button>
          <button
            type="button"
            className={styles.embedJump}
            data-testid="embed-jump-source"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (targetNodeId) onJump(targetNodeId, targetBlockId);
            }}
          >
            前往源块编辑 ↗
          </button>
        </div>
      </div>

      {status === "loading" && <div className={styles.embedMuted}>正在同步源块内容…</div>}
      {status === "ready" && preview?.doc && (
        <Suspense fallback={<div className={styles.embedMuted}>正在渲染预览…</div>}>
          <EmbedBlockContent
            doc={preview.doc}
            blockId={targetBlockId}
            onJump={onJump}
          />
        </Suspense>
      )}
      {status === "missing" && (
        <div className={styles.embedMuted}>源块已删除或当前身份无阅读权限</div>
      )}
    </NodeViewWrapper>
  );
}
