import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLocalSearchIndex,
  groupRecentEdits,
  mergeSearchHits,
  searchLocalTitles,
  type Hit,
  type PaletteNodeInfo,
} from "./local-search.ts";

const filters = { mode: "all" as const, spaceId: null, tags: [], verifiedOnly: false };
const ids = (hits: readonly Hit[]) => hits.map(({ nodeId }) => nodeId);
const date = (day: number, hour = 10) => new Date(2026, 11, day, hour).toISOString();

function node(id: string, title: string, day: number, extra?: Partial<PaletteNodeInfo>): PaletteNodeInfo {
  return { id, title, updatedAt: date(day), ...extra };
}

function hit(nodeId: string, extra?: Partial<Hit>): Hit {
  return { nodeId, title: nodeId, updatedAt: date(14), spaceId: "work", snippet: "", matchIn: "title", ...extra };
}

const index = buildLocalSearchIndex([
  node("body-words", "Map for our Road", 16),
  node("substring", "Team Road Map", 16),
  node("new-prefix", "Road Map Notes", 15, { spaceId: "work", reviewState: "verified", tags: ["plan"] }),
  node("old-prefix", "Road Map Archive", 11, { spaceId: "work", reviewState: "stale", tags: ["plan"] }),
  node("exact", "  ROAD MAP  ", 3, { spaceId: "archive", reviewState: "verified", props: { tags: ["plan"] } }),
  node("hans", "文档排版与设计", 15),
  node("incomplete", "one two three four five six", 15),
], [{ id: "work", defaultTags: ["team"] }]);

test("local titles match immediately, rank phrases before token matches, and break ties by time", () => {
  assert.deepEqual(ids(searchLocalTitles(index, "road Map", filters)), ["exact", "new-prefix", "old-prefix", "substring", "body-words"]);
  assert.deepEqual(ids(searchLocalTitles(index, "设计，排版", filters)), ["hans"]);
  assert.deepEqual(ids(searchLocalTitles(index, "one two three four five six seven", filters)), []);
  assert.deepEqual(ids(searchLocalTitles(index, "", filters)), []);
});

test("title and tag-only queries honor space, all tags, verified status, and mode", () => {
  const scoped = { ...filters, mode: "title" as const, spaceId: "work", verifiedOnly: true, tags: ["plan", "team"] };
  assert.deepEqual(ids(searchLocalTitles(index, "road", scoped)), ["new-prefix"]);
  assert.deepEqual(ids(searchLocalTitles(index, "", scoped)), ["new-prefix"]);
  assert.deepEqual(ids(searchLocalTitles(index, "road", { ...scoped, mode: "commands" })), []);
  assert.deepEqual(ids(searchLocalTitles(index, "road", { ...scoped, tags: ["plan", "TEAM"] })), []);
  assert.deepEqual(ids(searchLocalTitles(index, "road", { ...scoped, spaceId: "archive", tags: ["plan"] })), ["exact"]);
});

test("recent edits group by local calendar date and put untitled drafts after named or annotated documents", () => {
  const entries = buildLocalSearchIndex([
    node("untitled", "无标题", 17, { spaceId: "work", tags: ["team"], ownTags: [], props: { icon: null, favorite: false } }),
    node("blank", "  ", 17, { props: { tags: [], icon: { value: " " }, cover: null } }),
    node("record", "Row", 17, { type: "record" }),
    node("today", "Report", 16, { reviewState: "verified" }),
    node("tagged", "无标题", 15, { tags: ["plan"] }),
    node("icon", "无标题", 14, { props: { icon: "📘" } }),
    node("custom", "无标题", 13, { props: { status: "In progress" } }),
    node("week-edge", "Past week", 9, { updatedAt: date(9, 0) }),
    node("earlier", "Older", 8, { reviewState: "verified" }),
    node("unknown", "Undated", 16, { updatedAt: "invalid" }),
  ]);
  const now = new Date(date(16));
  assert.deepEqual(groupRecentEdits(entries, filters, now).map(({ label, hits }) => [label, ids(hits)]), [
    ["今天", ["today"]],
    ["过去 7 天", ["tagged", "icon", "custom", "week-edge"]],
    ["更早", ["earlier", "unknown"]],
    ["未命名草稿", ["untitled", "blank"]],
  ]);
  assert.deepEqual(groupRecentEdits(entries, { ...filters, verifiedOnly: true }, now).flatMap(({ hits }) => ids(hits)), ["today", "earlier"]);
});

test("local search caps the largest match sets while keeping relevance and applies filters before the recent limit", () => {
  const entries = buildLocalSearchIndex([
    ...Array.from({ length: 18 }, (_, i) => node(`prefix-${i}`, `Plan ${i}`, 16 - i, { spaceId: "work" })),
    node("exact", "Plan", 1, { spaceId: "archive" }),
    node("draft", "", 16, { spaceId: "work" }),
  ]);
  assert.deepEqual(ids(searchLocalTitles(entries, "plan", filters)), ["exact", ...Array.from({ length: 13 }, (_, i) => `prefix-${i}`)]);
  const now = new Date(date(16));
  assert.deepEqual(groupRecentEdits(entries, { ...filters, spaceId: "archive" }, now).flatMap(({ hits }) => ids(hits)), ["exact"]);
  const groups = groupRecentEdits(entries, { ...filters, spaceId: "work" }, now);
  assert.equal(groups.slice(0, -1).flatMap(({ hits }) => hits).length, 12);
  assert.deepEqual(ids(groups.at(-1)!.hits), ["draft"]);
});

test("enriches local rows by node ID without reordering and appends remote-only hits once", () => {
  const local = [hit("first"), hit("second"), hit("second")];
  const body = hit("first", { matchIn: "body", blockId: "block-1", snippet: "Body excerpt" });
  const title = hit("second", { blockId: "block-2", snippet: "Exact excerpt", matchedHeadingPath: "Section" });
  const remote = [hit("other-body", { matchIn: "body" }), hit("extra-title"), title, body, hit("extra-title"), hit("other-body", { matchIn: "body" })];
  const { titles, bodies } = mergeSearchHits(local, remote, "all");
  assert.deepEqual(ids(titles), ["first", "second", "extra-title"]);
  assert.deepEqual(titles[0], { ...body, matchIn: "title" });
  assert.deepEqual(titles[1], title);
  assert.deepEqual(ids(bodies), ["other-body"]);
  assert.deepEqual(mergeSearchHits(local, remote, "title"), { titles: [local[0], title, hit("extra-title")], bodies: [] });
  assert.deepEqual(mergeSearchHits([], [body, hit("first")], "all"), { titles: [hit("first")], bodies: [] });
});
