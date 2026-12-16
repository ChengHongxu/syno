import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { readPageIcon } from "../../lib/page-identity.ts";
import { hasAllTags, normalizeTags } from "../../lib/tags.ts";
import { tokenizeSearchHighlight } from "./search-preview.ts";

export type FilterMode = "all" | "title" | "commands";
type EpistemicTier = "verified" | "reviewed" | "human_draft" | "agent_unreviewed" | "stale";

export interface PaletteNodeInfo {
  id: string;
  title: string;
  type?: string;
  spaceId?: string;
  parentId?: string | null;
  props?: Record<string, unknown>;
  tags?: string[];
  ownTags?: string[];
  reviewState?: string;
  epistemicTier?: EpistemicTier;
  excerpt?: string;
  updatedAt?: string;
}

export interface Hit {
  nodeId: string;
  title: string;
  spaceId: string;
  updatedAt: string;
  snippet: string;
  blockId?: string | null;
  matchIn?: "title" | "body";
  matchSource?: "keyword" | "semantic" | "hybrid";
  epistemicTier?: EpistemicTier;
  staleReason?: string | null;
  matchedHeadingPath?: string | null;
}

interface SearchFilters {
  mode: FilterMode;
  spaceId: string | null;
  tags: readonly string[];
  verifiedOnly: boolean;
}

interface IndexedNode {
  hit: Hit;
  title: string;
  updated: number;
  tags: ReadonlySet<string>;
  recent: boolean;
  untitledDraft: boolean;
}

const RESULT_LIMIT = 14;
const RECENT_LIMIT = 12;

function hasPageMetadata(node: PaletteNodeInfo, ownTags: string[]): boolean {
  return Boolean(ownTags.length || readPageIcon(node.props) || node.excerpt?.trim()) ||
    Object.entries(node.props ?? {}).some(([key, value]) => {
      if (key === "tags" || key === "icon" || value == null) return false;
      if (typeof value === "string") return Boolean(value.trim());
      if (typeof value === "object") return Object.keys(value).length > 0;
      return value !== false || key !== "favorite";
    });
}

export function buildLocalSearchIndex(
  nodes: readonly PaletteNodeInfo[],
  spaces?: readonly { id: string; defaultTags?: string[] }[],
) {
  const defaultTags = new Map(spaces?.map(({ id, defaultTags }) => [id, normalizeTags(defaultTags)]));
  const tags = new Set<string>();
  const entries = nodes.map((node): IndexedNode => {
    const title = node.title.trim();
    const spaceId = node.spaceId ?? "";
    const updatedAt = node.updatedAt ?? "";
    const updated = Date.parse(updatedAt);
    const ownTags = normalizeTags(node.ownTags ?? node.tags ?? node.props?.tags);
    const effectiveTags = new Set([...(node.ownTags ? normalizeTags(node.tags ?? ownTags) : ownTags), ...(defaultTags.get(spaceId) ?? [])]);
    for (const tag of effectiveTags) tags.add(tag);
    const epistemicTier = node.epistemicTier ?? (
      node.reviewState === "verified" || node.reviewState === "reviewed" || node.reviewState === "stale"
        ? node.reviewState : undefined
    );
    const titled = Boolean(title && title !== UNTITLED_PAGE_LABEL);
    return {
      hit: { nodeId: node.id, title: node.title, spaceId, updatedAt, snippet: "", matchIn: "title", epistemicTier },
      title: title.toLowerCase(),
      updated: Number.isFinite(updated) ? updated : -Infinity,
      tags: effectiveTags,
      recent: node.type !== "record",
      untitledDraft: !titled && !epistemicTier && !hasPageMetadata(node, ownTags),
    };
  });
  entries.sort((a, b) => b.updated - a.updated);
  return { entries, tags: [...tags].sort((a, b) => a.localeCompare(b, "zh-CN")) };
}

type SearchIndex = ReturnType<typeof buildLocalSearchIndex>;

function matchesFilters(node: IndexedNode, filters: SearchFilters): boolean {
  return (!filters.spaceId || node.hit.spaceId === filters.spaceId) &&
    (!filters.verifiedOnly || node.hit.epistemicTier === "verified") &&
    hasAllTags(node.tags, filters.tags);
}

export function searchLocalTitles(index: SearchIndex, query: string, filters: SearchFilters): Hit[] {
  const phrase = query.trim().toLowerCase();
  if (filters.mode === "commands" || (!phrase && filters.tags.length === 0)) return [];
  const terms = tokenizeSearchHighlight(phrase, Infinity);
  const hasSeparateTerms = terms.length > 0 && (terms.length > 1 || terms[0] !== phrase);
  // Entries already run newest-first, so each rank can stop collecting at the display limit.
  const ranks: Hit[][] = [[], [], [], []];
  for (const node of index.entries) {
    const rank = !phrase || node.title === phrase ? 0
      : node.title.startsWith(phrase) ? 1
      : node.title.includes(phrase) ? 2
      : hasSeparateTerms && terms.every((word) => node.title.includes(word)) ? 3
      : -1;
    if (rank === -1) continue;
    const bucket = ranks[rank]!;
    if (bucket.length === RESULT_LIMIT || !matchesFilters(node, filters)) continue;
    bucket.push(node.hit);
    if (ranks[0]!.length === RESULT_LIMIT) break;
  }
  return ranks.flat().slice(0, RESULT_LIMIT);
}

export function groupRecentEdits(index: SearchIndex, filters: SearchFilters, now: Date) {
  if (filters.mode === "commands") return [];
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const week = new Date(today);
  week.setDate(week.getDate() - 7);
  const todayStart = today.getTime();
  const weekStart = week.getTime();
  const groups = ["今天", "过去 7 天", "更早"].map((label) => ({ label, hits: [] as Hit[] }));
  // Drafts stay discoverable in their own group even when recent documents fill the limit.
  const drafts = { label: "未命名草稿", hits: [] as Hit[] };
  let count = 0;
  for (const node of index.entries) {
    if (!node.recent || !matchesFilters(node, filters)) continue;
    if (node.untitledDraft) {
      if (drafts.hits.length < RECENT_LIMIT) drafts.hits.push(node.hit);
    } else if (count < RECENT_LIMIT) {
      const group = node.updated >= todayStart ? 0 : node.updated >= weekStart ? 1 : 2;
      groups[group]!.hits.push(node.hit);
      count++;
    }
    if (count === RECENT_LIMIT && drafts.hits.length === RECENT_LIMIT) break;
  }
  return [...groups, drafts].filter(({ hits }) => hits.length > 0);
}

export function mergeSearchHits(local: readonly Hit[], remote: readonly Hit[], mode: FilterMode) {
  const titles: Hit[] = [];
  const bodies: Hit[] = [];
  if (mode === "commands") return { titles, bodies };

  const byNode = new Map<string, Hit>();
  for (const hit of remote) {
    if (mode === "title" && hit.matchIn === "body") continue;
    const previous = byNode.get(hit.nodeId);
    if (!previous || (previous.matchIn === "body" && hit.matchIn !== "body")) byNode.set(hit.nodeId, hit);
  }
  const seen = new Set<string>();
  for (const hit of local) {
    if (seen.has(hit.nodeId)) continue;
    seen.add(hit.nodeId);
    const enrichment = byNode.get(hit.nodeId);
    titles.push(enrichment ? { ...hit, ...enrichment, matchIn: "title" } : hit);
    byNode.delete(hit.nodeId);
  }
  for (const hit of byNode.values()) {
    (hit.matchIn === "body" ? bodies : titles).push(hit);
  }
  return { titles, bodies };
}
