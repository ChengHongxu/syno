import { hasAllTags } from "../lib/tags.ts";
import { SynoApiError } from "../lib/api.ts";
import { SPACE_LABEL } from "../lib/domain-labels.ts";
import { matchesItemSpace } from "./inbox-space.ts";

export const MEMORY_KIND_LABELS = {
  fact: "事实", preference: "偏好", episode: "经历", "procedure-reference": "经验方法",
};
export const VISIBILITY_LABELS = { owner: "仅自己可见", bot: "指定助手可见", project: `${SPACE_LABEL}共享` };
export const SENSITIVITY_LABELS = { public: "公开", normal: "普通", confidential: "***", restricted: "严格受限" };

export type MemoryStatus = "candidate" | "active" | "superseded" | "rejected";
export type MemoryTab = "candidate" | "active" | "history";
export interface InitialMemoryState {
  tab: "active" | "candidate";
  memoryId?: string;
}

export const MEMORY_STATUS_LABELS = {
  candidate: "待确认", active: "生效中", history: "历史记录", superseded: "已失效", rejected: "已驳回",
};
export const MEMORY_ACTION_LABELS = {
  refresh: "刷新列表", reject: "驳回", invalidate: "标记失效", delete: "彻底删除",
};

export const MEMORY_TAB_STATUSES: Record<MemoryTab, readonly MemoryStatus[]> = {
  candidate: ["candidate"], active: ["active"], history: ["superseded", "rejected"],
};

export interface MemoryItem {
  memoryId: string;
  revision: number;
  status: MemoryStatus;
  kind: keyof typeof MEMORY_KIND_LABELS;
  content: string;
  tags: readonly string[];
  visibility: keyof typeof VISIBILITY_LABELS;
  sensitivity: keyof typeof SENSITIVITY_LABELS;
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

export function mergeMemoryItems(previous: readonly MemoryItem[], incoming: readonly MemoryItem[]) {
  const byId = new Map(previous.map((item) => [item.memoryId, item]));
  for (const item of incoming) {
    const existing = byId.get(item.memoryId);
    if (!existing || item.revision >= existing.revision) byId.set(item.memoryId, item);
  }
  return [...byId.values()];
}

export function memoryListFilters(status: MemoryStatus, tags: readonly string[], spaceFilter: string) {
  return {
    status,
    ...(tags.length ? { tags, tagMatch: "all" as const } : {}),
    ...(spaceFilter === "all" ? {} : { spaceId: spaceFilter }),
    includeOutOfWindow: true,
    ...(status === "candidate" ? { reviewableOnly: true } : {}),
  };
}

export function matchesMemoryFilters(item: Pick<MemoryItem, "status" | "tags" | "spaceId">, tab: MemoryTab, tags: readonly string[], spaceFilter: string, defaultTags: readonly string[] = []) {
  return MEMORY_TAB_STATUSES[tab].includes(item.status)
    && matchesItemSpace(item.spaceId, spaceFilter)
    && (!tags.length || hasAllTags(new Set([...item.tags, ...defaultTags]), tags));
}

export function memoryStatusLabel(item: Pick<MemoryItem, "status" | "validFrom" | "validTo" | "supersededByMemoryId">, now = Date.now()) {
  if (item.status === "active") {
    if (Date.parse(item.validFrom) > now) return "未到生效时间";
    if (item.validTo && Date.parse(item.validTo) <= now) return "已到期";
  }
  if (item.status === "superseded" && item.supersededByMemoryId) return "已被替代";
  return MEMORY_STATUS_LABELS[item.status];
}

export function formatMemorySource(ref: string, getNodePath?: (nodeId: string) => string | undefined) {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):([a-zA-Z0-9_.-]+):([^:\s]+)$/.exec(ref);
  if (!match) return { label: ref, nodeId: null };
  const [, provider, kind, id] = match;
  const type = provider + ":" + kind;
  const shortId = id!.length > 16 ? id!.slice(0, 8) + "…" + id!.slice(-4) : id!;
  if (type === "syno:document") {
    return { label: getNodePath?.(id!) || "文档 · " + shortId, nodeId: id! };
  }
  if (type === "syno:manual") return { label: "手动记录", nodeId: null };
  return { label: (provider + " " + kind) + " · " + shortId, nodeId: null };
}

export function conflictingMemoryIds(error: unknown): string[] {
  if (!(error instanceof SynoApiError) || error.code !== "conflict") return [];
  const ids = (error.details as { conflictingMemoryIds?: unknown } | undefined)?.conflictingMemoryIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}
