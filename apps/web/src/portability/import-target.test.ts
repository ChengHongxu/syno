import assert from "node:assert/strict";
import test from "node:test";
import { resolveImportSpace } from "./import-target.ts";

const active = { id: "a", name: "Active" };
const other = { id: "b", name: "Other", archivedAt: null };
const archived = { id: "c", name: "Archived", archivedAt: "2026-12-15T00:00:00Z" };
const all = [active, other, archived];

test("defaults import to the active space and honors another active selection", () => {
  assert.deepEqual(resolveImportSpace(all, null, other.id), { spaces: [active, other], target: other });
  assert.equal(resolveImportSpace(all, active.id, other.id).target, active);
});

test("ignores archived and missing import targets", () => {
  assert.equal(resolveImportSpace(all, archived.id, other.id).target, other);
  assert.equal(resolveImportSpace(all, "missing", archived.id).target, active);
  assert.equal(resolveImportSpace([archived], archived.id, archived.id).target, undefined);
});
