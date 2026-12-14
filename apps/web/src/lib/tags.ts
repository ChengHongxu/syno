export const MAX_TAGS = 50;

export function normalizeTag(value: string): string {
  const tag = value.trim().replace(/^(?:#\s*)+/u, "").replace(/\s+/gu, " ");
  return /\p{Cc}/u.test(value) || [...tag].length > 64 ? "" : tag;
}

export function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const tags = input.flatMap((value) => typeof value === "string" ? [normalizeTag(value)] : []);
  return [...new Set(tags.filter(Boolean))];
}

const TAG_TOKEN = /(?<!\S)#(?:"([^"]+)"|([^#"\s,，。！？；、]+))/gu;

export function parseTagQuery(query: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const text = query.replace(TAG_TOKEN, (token, quoted: string | undefined, bare: string | undefined) => {
    const tag = normalizeTag(quoted ?? bare ?? "");
    if (!tag) return token;
    tags.push(tag);
    return "";
  });
  return { text: text.trim().replace(/\s+/gu, " "), tags: [...new Set(tags)] };
}

export function extractCaptureTags(text: string): { text: string; tags: string[] } {
  const edgeTags = /^(?:#[^#\s,，。！？；、]+(?:\s+|$))+|(?:^|\s+)(?:#[^#\s,，。！？；、]+\s*)+$/gu;
  const tags: string[] = [];
  const body = text.trim().replace(edgeTags, (part) => {
    const parsed = parseTagQuery(part);
    tags.push(...parsed.tags);
    return parsed.text;
  });
  return { text: body.trim(), tags: [...new Set(tags)] };
}

export interface WorkspaceTag {
  tag: string;
  nodeCount: number;
  memoryCount: number;
  totalCount: number;
}
