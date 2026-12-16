export function formatSearchBreadcrumb(segments: readonly string[]): string {
  return segments.map((segment) => segment.trim()).filter(Boolean)
    .filter((segment, index, path) => segment !== path[index - 1]).join(" / ");
}

const CJK_RE = /[一-鿿]/;
const ZH_SEGMENTER = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh-CN", { granularity: "word" })
  : null;

/** Match the server's lexical query tokens for highlighting. */
export function tokenizeSearchHighlight(query: string, limit = 6): string[] {
  const spans = CJK_RE.test(query)
    ? query.match(/[\p{L}\p{M}\p{N}\p{Pc}]+/gu) ?? []
    : query.trim().split(/\s+/).filter(Boolean);
  const terms = new Map<string, string>();
  for (const span of spans) {
    const words = ZH_SEGMENTER && span.length > 2 && CJK_RE.test(span)
      ? [...ZH_SEGMENTER.segment(span)].filter((word) => word.isWordLike).map((word) => word.segment)
      : [];
    const tokens = words.length === 0 || words.some((word) => word.length === 1 && CJK_RE.test(word))
      ? [span]
      : words;
    for (const token of tokens) {
      const key = token.toLowerCase();
      if (!terms.has(key)) terms.set(key, token);
    }
    if (terms.size >= limit) break;
  }
  return [...terms.values()].slice(0, limit);
}

function normalizePreviewText(text: string) {
  return text.trim().replace(/^(?:…|\.\.\.)+|(?:…|\.\.\.)+$/g, "").trim().replace(/\s+/g, " ");
}

function isSnippetInParagraph(match: string, rawParagraph: string): boolean {
  const paragraph = normalizePreviewText(rawParagraph);
  if (!paragraph) return false;
  if (paragraph.includes(match)) return true;
  if (!/(?:…|\.\.\.)\s*$/.test(rawParagraph)) return false;

  // The displayed paragraph may end partway through an otherwise identical hit.
  const minimumOverlap = Math.max(16, Math.ceil(match.length * 0.75));
  for (let length = Math.min(paragraph.length, match.length); length >= minimumOverlap; length--) {
    if (paragraph.endsWith(match.slice(0, length))) return true;
  }
  return false;
}

export function isDuplicatePreviewSnippet(
  snippet: string | undefined,
  preview: string | readonly string[] | undefined,
): boolean {
  if (!snippet || !preview) return false;
  const match = normalizePreviewText(snippet);
  if (!match) return false;
  const lines = typeof preview === "string" ? [preview] : preview;
  return lines.some((line) => isSnippetInParagraph(match, line));
}

export function isDuplicatePreviewHeading(
  headingPath: string | undefined,
  preview: readonly string[] | undefined,
): boolean {
  if (!headingPath || !preview || preview.length === 0) return false;
  const parts = headingPath.split("/").map(normalizePreviewText).filter(Boolean);
  const leaf = parts[parts.length - 1];
  if (!leaf) return false;
  return preview.some((line) => normalizePreviewText(line) === leaf);
}
