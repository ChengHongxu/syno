import { SynoApiError } from "../lib/api.ts";
import type { ContentScope } from "../lib/scope-labels.ts";

export const MEMORY_KIND_LABELS = {
  fact: "事实", preference: "偏好", episode: "经历", "procedure-reference": "经验方法",
};
export const VISIBILITY_LABELS = { owner: "仅自己可见", bot: "指定助手可见", project: "空间共享" };
export const CLASSIFICATION_LABELS = { public: "公开", personal: "个人", internal: "内部", restricted: "受限" };

export type MemoryStatus = "candidate" | "active" | "superseded" | "rejected";
export type MemoryTab = "candidate" | "active" | "history";
export type ScopeFilter = "all" | ContentScope;

export interface MemoryItem {
  memoryId: string;
  revision: number;
  status: MemoryStatus;
  kind: keyof typeof MEMORY_KIND_LABELS;
  content: string;
  scope: ContentScope;
  visibility: keyof typeof VISIBILITY_LABELS;
  classification: keyof typeof CLASSIFICATION_LABELS;
  evidenceKind: "observation" | "inference";
  producerPrincipalId: string;
  producerKind: "human" | "agent" | "service";
  sourceRefs: string[];
  confidence: number | null;
  validFrom: string;
  validTo: string | null;
  updatedAt: string;
  spaceId: string | null;
  botPrincipalId: string | null;
  semanticKey: string | null;
  reviewReason: string | null;
  invalidationReason: string | null;
  supersededByMemoryId: string | null;
}

export function memoryListFilters(status: MemoryStatus, scope: ScopeFilter, spaceFilter: string) {
  return {
    status,
    ...(scope === "all" ? {} : { scope, includeMixed: false }),
    ...(spaceFilter === "all" ? {} : { spaceId: spaceFilter }),
    ...(status === "active" ? {} : { includeOutsideValidity: true }),
    ...(status === "candidate" ? { reviewableOnly: true } : {}),
  };
}

const SOURCE_LABELS: Record<string, string> = {
  "syno:document": "文档",
  "syno:manual": "手动记录",
  "bothub:execution": "任务执行",
  "lifelog:observation": "生活记录",
};

export function formatMemorySource(ref: string, getNodePath?: (nodeId: string) => string | undefined) {
  const match = /^([a-z][a-z0-9_-]*):([a-z][a-z0-9_-]*):([A-Za-z0-9._-]+)$/.exec(ref);
  if (!match) return { label: ref, nodeId: null };
  const [, provider, kind, id] = match;
  const type = provider + ":" + kind;
  const shortId = id!.length > 16 ? id!.slice(0, 8) + "…" + id!.slice(-4) : id!;
  if (type === "syno:document") {
    return { label: getNodePath?.(id!) || "文档 · " + shortId, nodeId: id! };
  }
  if (type === "syno:manual") return { label: "手动记录", nodeId: null };
  return { label: (SOURCE_LABELS[type] ?? provider + " " + kind) + " · " + shortId, nodeId: null };
}

export function conflictingMemoryIds(error: unknown): string[] {
  if (!(error instanceof SynoApiError) || error.code !== "conflict") return [];
  const ids = (error.details as { conflictingMemoryIds?: unknown } | undefined)?.conflictingMemoryIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}
