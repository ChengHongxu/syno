/**
 * 同步嵌入块（Transclusion）前端渲染视图 + 源文档块读取短时缓存。
 */
import { useEffect, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { callOp } from "../../lib/api.ts";
import styles from "./LinkGraph.module.css";

export interface PreviewBlockTree {
  root: string[];
  blocks: Record<
    string,
    {
      id: string;
      type: string;
      content?: Array<{ type: string; text?: string }>;
      children?: string[];
    }
  >;
}

export interface NodeDocPreview {
  id: string;
  title: string;
  doc: PreviewBlockTree | null;
  text: string;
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
    node: { id: string; title: string };
    doc: PreviewBlockTree | null;
    text: string;
  }>("node.get", { nodeId, includeDoc: true }, token).then((res) => ({
    id: res.node.id,
    title: res.node.title || "未命名页面",
    doc: res.doc,
    text: res.text ?? "",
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
  const [title, setTitle] = useState<string>("");
  const [content, setContent] = useState<string | null>(null);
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
    setStatus("loading");
    fetchNodeDocPreview(targetNodeId, token)
      .then((preview) => {
        if (cancelled) return;
        setTitle(preview.title);
        const text = renderBlockSubtreeText(preview.doc, targetBlockId);
        if (text === null) {
          setStatus("missing");
          setContent(null);
        } else {
          setStatus("ready");
          setContent(text);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus("missing");
          setContent(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [targetNodeId, targetBlockId, token, version]);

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
        <button
          type="button"
          className={styles.embedJump}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (targetNodeId) onJump(targetNodeId, targetBlockId);
          }}
        >
          <span>同步嵌入块 · ↗ {title || "源页面"}</span>
        </button>
        {targetBlockId && <span className={styles.embedMeta}>#{targetBlockId.slice(-6)}</span>}
      </div>
      {status === "loading" && <div className={styles.embedMuted}>正在同步源块内容…</div>}
      {status === "ready" && <div className={styles.embedBody}>{content}</div>}
      {status === "missing" && (
        <div className={styles.embedMuted}>源块已删除或当前身份无阅读权限</div>
      )}
    </NodeViewWrapper>
  );
}
