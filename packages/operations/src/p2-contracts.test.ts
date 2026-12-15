import assert from "node:assert/strict";
import { test } from "node:test";
import { OperationRegistry } from "./index.js";

const registry = new OperationRegistry();

test("Phase 2A exposes only its reads to MCP and flags space deletion as high risk", () => {
  const tools = new Set(registry.mcpNameMap().values());
  for (const name of ["workspace.get", "node.getBatch"]) {
    const op = registry.get(name);
    assert.equal(op.readOnly, true);
    assert.equal(op.baseRisk, 0);
    assert.ok(tools.has(name));
  }
  for (const name of ["space.archive", "space.restore", "space.delete", "workspace.update",
    "principal.invite", "principal.setStatus", "inbox.retryFailedSession"]) {
    const op = registry.get(name);
    assert.equal(op.humanOnly, true);
    assert.equal(op.readOnly, false);
    assert.ok(!tools.has(name));
  }
  assert.equal(registry.get("space.delete").baseRisk, 3);
});

test("Phase 2A input schemas apply defaults and enforce limits", () => {
  assert.deepEqual(registry.get("space.list").input.parse({}), { includeArchived: false });
  assert.deepEqual(registry.get("node.getBatch").input.parse({ nodeIds: [] }), { nodeIds: [], includeAncestors: false });
  assert.ok(registry.get("node.getBatch").input.safeParse({ nodeIds: Array(50).fill("id") }).success);
  assert.ok(!registry.get("node.getBatch").input.safeParse({ nodeIds: Array(51).fill("id") }).success);
  assert.ok(!registry.get("node.getBatch").input.safeParse({ nodeIds: [""] }).success);
  assert.ok(!registry.get("space.create").input.safeParse({ name: "Test", icon: "i".repeat(17) }).success);
  assert.ok(registry.get("space.update").input.safeParse({ spaceId: "id", icon: null }).success);
  assert.ok(!registry.get("principal.invite").input.safeParse({ displayName: "Member", handle: "member", role: "owner" }).success);
  assert.ok(!registry.get("principal.setStatus").input.safeParse({ principalId: "id", status: "revoked" }).success);
  assert.ok(!registry.get("inbox.retryFailedSession").input.safeParse({ sessionId: "id", instruction: " " }).success);
});
