import assert from "node:assert/strict";
import test from "node:test";
import { aggregateInspectorActivity } from "./inspector-activity.ts";

function edit(id: string, time: string, principalId = "cheng", op = "node.updateProps", nodeId = "page") {
  return { id, principalId, op, nodeId, createdAt: `2025-12-02T12:${time}Z`, payload: { id } };
}

test("folds ten same-author property edits into one entry with ordered details and an absolute time span", () => {
  const entries = Object.freeze(Array.from({ length: 10 }, (_, index) =>
    edit(String(index), `00:${19 - index}`),
  ));
  assert.deepEqual(aggregateInspectorActivity(entries), [{
    kind: "group",
    entries,
    startedAt: entries[9]!.createdAt,
    endedAt: entries[0]!.createdAt,
  }]);
});

test("uses a five-minute total span in ascending and descending order", () => {
  const earliest = edit("a", "00:00");
  const boundary = edit("b", "05:00");
  const outside = edit("c", "05:01");
  assert.deepEqual(aggregateInspectorActivity([earliest, boundary, outside]), [
    { kind: "group", entries: [earliest, boundary], startedAt: earliest.createdAt, endedAt: boundary.createdAt },
    { kind: "entry", entry: outside },
  ]);
  assert.deepEqual(aggregateInspectorActivity([outside, boundary, earliest]), [
    { kind: "group", entries: [outside, boundary], startedAt: boundary.createdAt, endedAt: outside.createdAt },
    { kind: "entry", entry: earliest },
  ]);
});

test("separates property runs at a different author, page, operation, or invalid timestamp", () => {
  const entries = [
    edit("a", "00:00"),
    edit("b", "00:01", "another-author"),
    edit("c", "00:02", "cheng", "node.updateProps", "another-page"),
    edit("d", "00:03", "cheng", "node.updateBody"),
    edit("e", "00:04", "cheng", "node.updateBody"),
    edit("f", "00:05"),
    { ...edit("g", "00:06"), createdAt: "invalid" },
    edit("h", "00:07"),
  ];
  assert.deepEqual(aggregateInspectorActivity(entries), entries.map((entry) => ({ kind: "entry", entry })));
});

test("retains original positions for content changes between property runs", () => {
  const firstRun = [edit("a", "00:03"), edit("b", "00:03")] as const;
  const content = edit("c", "00:02", "cheng", "node.patchBlocks");
  const secondRun = [edit("d", "00:01"), edit("e", "00:00")] as const;
  assert.deepEqual(aggregateInspectorActivity([...firstRun, content, ...secondRun]), [
    { kind: "group", entries: firstRun, startedAt: firstRun[0].createdAt, endedAt: firstRun[1].createdAt },
    { kind: "entry", entry: content },
    { kind: "group", entries: secondRun, startedAt: secondRun[1].createdAt, endedAt: secondRun[0].createdAt },
  ]);
  assert.deepEqual(aggregateInspectorActivity([]), []);
});
