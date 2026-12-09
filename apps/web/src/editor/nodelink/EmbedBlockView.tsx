/**
 * 同步嵌入块（Transclusion）前端渲染视图 + 源文档块读取短时缓存。
 */
import { lazy, Suspense, useEffect, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { callOp } from "../../lib/api.ts";
import styles from "./LinkGraph.module.css";

const EmbedBlockContent = lazy(() =>
  import("./EmbedBlockContent.tsx").then((m) => ({ default: m.EmbedBlockContent })),
);

export interface PreviewInlineNode {
  type: string;
  text?: string;
  latex?: string;
  id?: string;
  label?: string;
  marks?: Array<string | { type: string; attrs?: Record<string, unknown> }>;
}

export interface PreviewBlock {
  id: string;
  type: string;
  content?: PreviewInlineNode[];
  props?: Record<string, unknown>;
  children?: string[];
}

export interface PreviewBlockTree {
  root: string[];
  blocks: Record<string, PreviewBlock>;
}

export interface NodeDocPreview {
  id: string;
  title: string;
  doc: PreviewBlockTree | null;
  text: string;
  updatedAt?: string;
  fetchedAt: number;
}

interface CacheEntry {
  data: Promise<NodeDocPreview>;
  expiresAt: number;
}

const previewCache = new Map<string, CacheEntry>();

export function invalidateNodePreviewCache(nodeId?: string): void {
  if (!nodeId) {
    previewCache.clear();
    return;
  }
  for (const key of previewCache.keys()) {
    if (key.startsWith(`${nodeId}:`)) previewCache.delete(key);
  }
}

export function fetchNodeDocPreview(nodeId: string, token: string): Promise<NodeDocPreview> {
  const key = `${nodeId}:${token.slice(-12)}`;
  const now = Date.now();
  const hit = previewCache.get(key);
  if (hit && hit.expiresAt > now) return hit.data;

  const p = callOp<{
    node: { id: string; title: string; updatedAt?: string };
    doc: PreviewBlockTree | null;
    text: string;
  }>("node.get", { nodeId, includeDoc: true }, token).then((res) => ({
    id: res.node.id,
    title: res.node.title || "未命名页面",
    doc: res.doc,
    text: res.text ?? "",
    updatedAt: res.node.updatedAt,
    fetchedAt: Date.now(),
  }));
  p.catch(() => {
    previewCache.delete(key);
  });
  previewCache.set(key, { data: p, expiresAt: now + 6000 });
  return p;
}

export function renderBlockSubtreeText(doc: PreviewBlockTree | null, blockId: string): string | null {
  if (!doc || !doc.blocks[blockId]) return null;
  const lines: string[] = [];
  const visit = (id: string, depth: number) => {
    const b = doc.blocks[id];
    if (!b) return;
    const inline = (b.content ?? []).map((n) => n.text ?? "").join("").trim();
    if (inline) {
      lines.push(`${"  ".repeat(depth)}${inline}`);
    }
    for (const childId of b.children ?? []) {
      visit(childId, depth + (inline ? 1 : 0));
    }
  };
  visit(blockId, 0);
  return lines.join("\n").trim() || "（空白块）";
}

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

export interface EmbedRuntimeContext {
  token: string;
  onJump: (nodeId: string, blockId: string) => void;
  version: number;
}

let activeEmbedContext: EmbedRuntimeContext = {
  token: "",
  onJump: () => {},
  version: 0,
};

const listeners = new Set<() => void>();

export function updateEmbedRuntimeContext(next: EmbedRuntimeContext): void {
  activeEmbedContext = next;
  for (const fn of listeners) fn();
}

export function EmbedBlockView({ node, selected }: NodeViewProps) {
  const targetNodeId = String(node.attrs["targetNodeId"] ?? "");
  const targetBlockId = String(node.attrs["targetBlockId"] ?? "");
  const [, setTick] = useState(0);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [preview, setPreview] = useState<NodeDocPreview | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "missing">("loading");

  useEffect(() => {
    const fn = () => setTick((t) => t + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);

  const { token, onJump, version } = activeEmbedContext;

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
