import assert from "node:assert/strict";
import { test } from "node:test";
import { findDuplicateHomeCardTitles } from "./home-card-context.ts";

test("marks only duplicate display titles among the visible cards", () => {
  const titles = ["周报", "周报", "速记本", "速记本", "里程碑"];
  assert.deepEqual(findDuplicateHomeCardTitles(titles.slice(0, 3)), new Set(["周报"]));
  assert.deepEqual(findDuplicateHomeCardTitles(titles), new Set(["周报", "速记本"]));
});
