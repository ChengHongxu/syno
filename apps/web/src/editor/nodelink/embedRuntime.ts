import { callOp } from "../../lib/api.ts";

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

export function getEmbedRuntimeContext(): EmbedRuntimeContext {
  return activeEmbedContext;
}

export function subscribeEmbedRuntimeContext(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
