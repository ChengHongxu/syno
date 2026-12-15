import assert from "node:assert/strict";
import { test } from "node:test";
import { callOp, getPrincipalSelf, resetPrincipalCache } from "../../lib/api.ts";
import { putCachedDocMeta } from "../../lib/doc-cache.ts";
import { readShellNode } from "./useShellDocIOState.ts";

const token = "shell-node-test";
const collection = { id: "database", title: "项目数据库", type: "collection", spaceId: "space" };

test("a failed batch keeps the cached collection type and can hydrate on reconnect", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let online = false;
  const ancestor = { id: "parent", title: "项目", spaceId: "space" };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("principal.whoami")) return Response.json({ principal: { id: "human" } });
    if (url.endsWith("workspace.getAgentsFrozen")) return Response.json({ workspaceId: "workspace" });
    if (!online) throw new TypeError("Failed to fetch");
    return Response.json({ nodes: [collection], ancestorsByNodeId: { [collection.id]: [ancestor] } });
  });
  await getPrincipalSelf(token);
  putCachedDocMeta(collection);

  const offline = await readShellNode(token, collection.id);
  assert.equal(offline.status, "retry");
  assert.deepEqual(offline.cached, collection);

  online = true;
  assert.deepEqual(await readShellNode(token, collection.id), {
    status: "ready", node: collection, ancestors: [ancestor],
  });
});

test("only explicit denial or absence marks the page missing", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ nodes: [] }));
  assert.deepEqual(await readShellNode(token, "missing"), { status: "missing" });
  for (const status of [403, 404]) {
    fetch.mock.mockImplementation(async () => Response.json({}, { status }));
    assert.deepEqual(await readShellNode(token, "missing"), { status: "missing" });
  }
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 503 }));
  const result = await readShellNode(token, "missing");
  assert.equal(result.status, "retry");
  assert.equal(result.cached, null);
});

test("reopening a document refreshes the batch title and leaves the full metadata read independent", async (t) => {
  const opNames: string[] = [];
  let title = "旧标题";
  const trust = { epistemicTier: "agent_draft", taintedByNodeId: "source" };
  const docId = "document";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const op = url.split("/").at(-1)!;
    opNames.push(op);
    const node = { id: docId, spaceId: "space", title };
    return Response.json(op === "node.getBatch" ? { nodes: [node] } : { node: { ...node, ...trust } });
  });

  const first = await readShellNode(token, docId);
  assert.equal(first.status, "ready");
  assert.equal(first.node.title, "旧标题");
  title = "新标题";
  const reopened = await readShellNode(token, docId);
  assert.equal(reopened.status, "ready");
  assert.equal(reopened.node.title, "新标题");
  assert.ok(!("epistemicTier" in reopened.node));

  const { node } = await callOp<{ node: { title: string } & typeof trust }>("node.get", { nodeId: docId, includeDoc: false }, token);
  assert.equal(node.title, reopened.node.title);
  assert.equal(node.epistemicTier, trust.epistemicTier);
  assert.equal(node.taintedByNodeId, trust.taintedByNodeId);
  assert.deepEqual(opNames, ["node.getBatch", "node.getBatch", "node.get"]);
});
