import assert from "node:assert/strict";
import test from "node:test";
import { groupSpaces, isLastActiveSpace, spaceIdentityFields, type ManagedSpace } from "./space-settings.ts";

const current: ManagedSpace = { id: "a", name: "First", icon: null, archivedAt: null, defaultTags: [], defaultSensitivity: "normal" };
const archived: ManagedSpace = { ...current, id: "b", archivedAt: "2026-12-15T00:00:00Z" };
const other: ManagedSpace = { ...current, id: "c" };

test("groups spaces without changing their relative order", () => {
  assert.deepEqual(groupSpaces([other, archived, current]), { active: [other, current], archived: [archived] });
  assert.deepEqual(groupSpaces([]), { active: [], archived: [] });
});

test("protects the last active space without disabling deletion of archived spaces", () => {
  assert.equal(isLastActiveSpace(current, [current, archived]), true);
  assert.equal(isLastActiveSpace(archived, [current, archived]), false);
  assert.equal(isLastActiveSpace(current, [current, other, archived]), false);
});

test("sends trimmed space names and uses null to remove an optional icon", () => {
  assert.deepEqual(spaceIdentityFields(" 文档空间 ", " 📚 "), { name: "文档空间", icon: "📚" });
  assert.deepEqual(spaceIdentityFields(" 文档空间 ", "  "), { name: "文档空间", icon: null });
  assert.deepEqual(spaceIdentityFields(" 文档空间 ", null), { name: "文档空间", icon: null });
});
