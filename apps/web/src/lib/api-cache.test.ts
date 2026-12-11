import assert from "node:assert/strict";
import { test } from "node:test";
import { callOp, getCacheAccess, getPrincipalSelf, resetPrincipalCache } from "./api.ts";
import { makeCacheKey } from "./idb-cache.ts";

test("RPC reads require confirmed identity and responses from a prior login cannot populate caches", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let active = { principal: "alice", workspace: "workspace-a" };
  let release!: (response: Response) => void;
  let reads = 0;
  t.mock.method(globalThis, "fetch", (url: string) => {
    if (url.endsWith("principal.whoami")) return Promise.resolve(Response.json({ principal: { id: active.principal } }));
    if (url.endsWith("workspace.getAgentsFrozen")) return Promise.resolve(Response.json({ workspaceId: active.workspace }));
    reads += 1;
    if (reads === 1) return new Promise<Response>((resolve) => { release = resolve; });
    return Promise.resolve(Response.json({ spaces: [active.principal] }));
  });

  assert.equal(getCacheAccess("cookie"), null);
  await getPrincipalSelf("cookie");
  const alice = getCacheAccess("cookie")!;
  const oldRead = callOp("space.list", {}, "cookie");
  resetPrincipalCache();
  assert.equal(alice.signal.aborted, true);
  active = { principal: "bob", workspace: "workspace-b" };
  await getPrincipalSelf("cookie");
  const bob = getCacheAccess("cookie")!;
  assert.notEqual(makeCacheKey(alice, "space.list", {}), makeCacheKey(bob, "space.list", {}));
  assert.notEqual(makeCacheKey(bob, "space.list", {}), makeCacheKey({ ...bob, workspaceId: alice.workspaceId }, "space.list", {}));
  assert.notEqual(makeCacheKey(bob, "space.list", {}), makeCacheKey({ ...bob, principalId: alice.principalId }, "space.list", {}));
  const aliceRejection = assert.rejects(oldRead, { code: "unauthorized" });
  assert.deepEqual(await callOp("space.list", {}, "cookie"), { spaces: ["bob"] });
  release(Response.json({ spaces: ["alice"] }));
  await aliceRejection;
  assert.deepEqual(await callOp("space.list", {}, "cookie"), { spaces: ["bob"] });
  assert.equal(reads, 2);
});
