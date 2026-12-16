import { tagColors } from "@syno/ui";

export type TagColor = typeof tagColors[number];

const colorLabels = ["灰", "棕", "橙", "黄", "绿", "青", "蓝", "紫", "粉", "红"];
export const TAG_COLOR_OPTIONS = tagColors.map((color, index) => ({ color, label: colorLabels[index]! }));

export function defaultTagColor(tag: string): TagColor {
  let hash = 2166136261;
  for (const char of tag) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return tagColors[1 + (hash >>> 0) % (tagColors.length - 1)]!;
}

export function resolveTagColor(tag: string, colorMap?: Readonly<Record<string, TagColor>>): TagColor {
  return colorMap && Object.hasOwn(colorMap, tag) ? colorMap[tag]! : defaultTagColor(tag);
}

export function tagColorStyle(color: TagColor) {
  return { backgroundColor: `var(--tag-${color}-bg)`, color: `var(--tag-${color}-ink)` };
}

export const MAX_TAGS = 50;

export function trimTagText(value: string): string {
  return value.trim().replace(/^(?:#\s*)+/u, "").replace(/\s+/gu, " ");
}

export function normalizeTag(value: string): string {
  const tag = trimTagText(value);
  return /\p{Cc}/u.test(value) || [...tag].length > 64 ? "" : tag;
}

export function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const tags = input.flatMap((value) => typeof value === "string" ? [normalizeTag(value)] : []);
  return [...new Set(tags.filter(Boolean))];
}

export function appendTagValues(current: readonly string[], draft: string): string[] | null {
  const tags = new Set(current);
  const previousSize = tags.size;
  for (const item of draft.split(/[,，]/)) {
    const tag = item.trim();
    if (tag) tags.add(tag);
  }
  return tags.size > previousSize ? [...tags] : null;
}

const TAG_TOKEN = /(?<!\S)#(?:"([^"\r\n]*)("|(?=[\r\n]|$))|([^"\s,，。！？；、]+))/gu;

interface TagSpan {
  start: number;
  end: number;
  tag: string;
  quoted: boolean;
}

function tagSpans(text: string): TagSpan[] {
  return Array.from(text.matchAll(TAG_TOKEN), (match) => {
    const [raw, quoted, closingQuote, bare] = match;
    const start = match.index;
    const value = closingQuote ? quoted : bare;
    const tag = value && (closingQuote || !value.includes("#")) ? normalizeTag(value) : "";
    return { start, end: start + raw.length, tag, quoted: quoted !== undefined };
  });
}

function withoutTags(text: string, spans: readonly TagSpan[]) {
  let body = "";
  let cursor = 0;
  const tags = new Set<string>();
  for (const { start, end, tag } of spans) {
    body += text.slice(cursor, start);
    cursor = end;
    tags.add(tag);
  }
  return { text: body + text.slice(cursor), tags: [...tags] };
}

export function parseTagQuery(query: string): { text: string; tags: string[] } {
  const { text, tags } = withoutTags(query, tagSpans(query).filter(({ tag }) => Boolean(tag)));
  return { text: text.trim().replace(/\s+/gu, " "), tags };
}

export function extractCaptureTags(text: string): { text: string; tags: string[] } {
  const spans = tagSpans(text).filter(({ end, tag, quoted }) =>
    tag && !quoted && (end === text.length || /\s/u.test(text[end]!)),
  );
  let left = 0;
  let start = 0;
  for (const span of spans) {
    if (/\S/u.test(text.slice(start, span.start))) break;
    left += 1;
    start = span.end;
  }

  let right = spans.length;
  let end = text.length;
  while (right > left) {
    const span = spans[right - 1]!;
    if (/\S/u.test(text.slice(span.end, end))) break;
    right -= 1;
    end = span.start;
  }

  return withoutTags(text, [...spans.slice(0, left), ...spans.slice(right)]);
}

export function hasAllTags(tags: ReadonlySet<string>, selected: readonly string[]): boolean {
  return selected.every((tag) => tags.has(tag));
}

export interface WorkspaceTag {
  tag: string;
  nodeCount: number;
  memoryCount: number;
  totalCount: number;
  color: TagColor | null;
}
