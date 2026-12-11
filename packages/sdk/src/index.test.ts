import test from "node:test";
import assert from "node:assert/strict";
import {
  McpAppBridgeError,
  SynoApiError,
  SynoClient,
  SynoMcpAppGuest,
  type JsonRpcRequest,
  type McpAppMessageEvent,
  type McpAppMessageSource,
  type McpAppPostMessageTarget,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

test("SynoClient.callOp sends Bearer auth, x-syno-session header, and parses response", async () => {
  const captured: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];

  const client = new SynoClient({
    baseUrl: "https://syno.example.com///",
    token: "syno_pat_test123",
    fetch: async (input, init) => {
      captured.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return jsonResponse({ node: { id: "n1", title: "Hello" }, doc: null, text: "Hello" });
    },
  });

  const res = await client.callOp<{ node: { id: string; title: string } }>(
    "node.get",
    { nodeId: "n1", includeDoc: true },
    { sessionId: "sess-1" },
  );

  assert.equal(res.node.id, "n1");
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.url, "https://syno.example.com/api/ops/node.get");
  assert.equal(captured[0]!.method, "POST");
  assert.equal(captured[0]!.headers.get("authorization"), "Bearer syno_pat_test123");
  assert.equal(captured[0]!.headers.get("x-syno-session"), "sess-1");
  assert.deepEqual(captured[0]!.body, { nodeId: "n1", includeDoc: true });
});

test("SynoClient retries on 429 (with Retry-After) and 503 with exponential backoff", async () => {
  let attempts = 0;
  const timestamps: number[] = [];

  const client = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "tok",
    maxRetries: 3,
    retryBaseDelayMs: 5,
    fetch: async () => {
      attempts++;
      timestamps.push(Date.now());
      if (attempts === 1) {
        return jsonResponse(
          { error: { code: "rate_limited", message: "Too many requests" } },
          429,
          { "retry-after": "0.01" },
        );
      }
      if (attempts === 2) {
        return jsonResponse({ error: { code: "unavailable", message: "Backend restarting" } }, 503);
      }
      return jsonResponse({ ok: true, attempts });
    },
  });

  const res = await client.callOp<{ ok: boolean; attempts: number }>("space.list");
  assert.equal(res.ok, true);
  assert.equal(attempts, 3);
  assert.ok(timestamps[1]! - timestamps[0]! >= 5, "should honor Retry-After delay");
});

test("SynoClient throws typed SynoApiError immediately on non-retryable 4xx and after exhausting 503 retries", async () => {
  let forbiddenCalls = 0;
  const client1 = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "tok",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      forbiddenCalls++;
      return jsonResponse(
        { error: { code: "forbidden", message: "No access", details: { nodeId: "n9" } } },
        403,
      );
    },
  });

  await assert.rejects(
    () => client1.callOp("node.get", { nodeId: "n9" }),
    (err: unknown) => {
      assert.ok(err instanceof SynoApiError);
      assert.equal(err.status, 403);
      assert.equal(err.code, "forbidden");
      assert.equal(err.message, "No access");
      assert.deepEqual(err.details, { nodeId: "n9" });
      assert.equal(err.opName, "node.get");
      return true;
    },
  );
  assert.equal(forbiddenCalls, 1, "403 must not be retried");

  let unavailableCalls = 0;
  const client2 = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "tok",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      unavailableCalls++;
      return jsonResponse({ error: { code: "service_unavailable", message: "Still down" } }, 503);
    },
  });

  await assert.rejects(
    () => client2.callOp("space.list"),
    (err: unknown) => {
      assert.ok(err instanceof SynoApiError);
      assert.equal(err.status, 503);
      assert.equal(err.code, "service_unavailable");
      return true;
    },
  );
  assert.equal(unavailableCalls, 3, "initial + 2 retries = 3 attempts");
});

test("SynoClient invokes onTokenRefresh once on 401 and retries with refreshed token", async () => {
  const seenAuth: string[] = [];
  let refreshedCount = 0;

  const client = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "expired_token",
    onTokenRefresh: async () => {
      refreshedCount++;
      return "fresh_token_456";
    },
    fetch: async (_url, init) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenAuth.push(auth);
      if (auth === "Bearer expired_token") {
        return jsonResponse({ error: { code: "unauthorized", message: "Expired" } }, 401);
      }
      return jsonResponse({ spaces: [{ id: "sp1", name: "Docs" }] });
    },
  });

  const res = await client.callOp<{ spaces: Array<{ id: string }> }>("space.list");
  assert.equal(res.spaces[0]?.id, "sp1");
  assert.equal(refreshedCount, 1);
  assert.deepEqual(seenAuth, ["Bearer expired_token", "Bearer fresh_token_456"]);
});

test("SynoClient.paginate iterates string cursor pages and node.list object cursor pages", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const client = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "tok",
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      if (String(url).endsWith("/api/ops/node.query")) {
        if (!body["cursor"]) {
          return jsonResponse({ nodes: [{ id: "a" }, { id: "b" }], nextCursor: "c2" });
        }
        if (body["cursor"] === "c2") {
          return jsonResponse({ nodes: [{ id: "c" }], nextCursor: null });
        }
      }
      if (String(url).endsWith("/api/ops/node.list")) {
        if (!body["after"]) {
          return jsonResponse({
            nodes: [{ id: "n1" }],
            nextCursor: { sortKey: "a0", id: "n1" },
          });
        }
        return jsonResponse({ nodes: [{ id: "n2" }], nextCursor: null });
      }
      return jsonResponse({ items: [], nextCursor: null });
    },
  });

  const queried: Array<{ id: string }> = [];
  for await (const item of client.paginate<{ id: string }>("node.query", { limit: 2 })) {
    queried.push(item);
  }
  assert.deepEqual(
    queried.map((x) => x.id),
    ["a", "b", "c"],
  );
  assert.equal(bodies[1]?.["cursor"], "c2");

  const listed: Array<{ id: string }> = [];
  for await (const item of client.paginate<{ id: string }>("node.list", { spaceId: "sp1", limit: 1 })) {
    listed.push(item);
  }
  assert.deepEqual(
    listed.map((x) => x.id),
    ["n1", "n2"],
  );
  assert.deepEqual(bodies[3]?.["after"], { sortKey: "a0", id: "n1" });
});

test("SynoClient.withSession creates and closes session on success, fails session on error", async () => {
  const calls: Array<{ op: string; body: Record<string, unknown>; sessionHeader: string | null }> = [];

  const client = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "agent_pat",
    maxRetries: 0,
    fetch: async (url, init) => {
      const op = String(url).split("/api/ops/")[1] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const sessionHeader = new Headers(init?.headers).get("x-syno-session");
      calls.push({ op, body, sessionHeader });

      if (op === "session.create") {
        return jsonResponse({
          session: {
            id: `sess-${calls.length}`,
            principalId: "agent-1",
            title: String(body["title"] ?? ""),
            status: "open",
            errorMessage: null,
            failedOp: null,
            targetNodeId: null,
            acknowledgedAt: null,
            startedAt: "2026-01-01T00:00:00Z",
            closedAt: null,
          },
        });
      }
      if (op === "session.close") {
        return jsonResponse({ session: { id: body["sessionId"], status: "closed" } });
      }
      if (op === "session.fail") {
        return jsonResponse({ session: { id: body["sessionId"], status: "failed" } });
      }
      if (op === "node.patchBlocks" && body["nodeId"] === "bad-node") {
        return jsonResponse({ error: { code: "conflict", message: "Version mismatch" } }, 409);
      }
      return jsonResponse({ ok: true });
    },
  });

  // 1. Success path
  const result = await client.withSession("Sync docs", async (sessionId, scoped) => {
    assert.equal(sessionId, "sess-1");
    await scoped.callOp("node.get", { nodeId: "doc-1" });
    return 42;
  });
  assert.equal(result, 42);
  assert.deepEqual(
    calls.map((c) => [c.op, c.sessionHeader]),
    [
      ["session.create", null],
      ["node.get", "sess-1"],
      ["session.close", null],
    ],
  );

  // 2. Failure path
  calls.length = 0;
  await assert.rejects(
    () =>
      client.withSession("Failing run", async (_sessionId, scoped) => {
        await scoped.patchBlocks("bad-node", [{ op: "delete", blockId: "b1" }], "cleanup");
      }),
    (err: unknown) => {
      assert.ok(err instanceof SynoApiError);
      assert.equal(err.code, "conflict");
      return true;
    },
  );
  assert.equal(calls[0]?.op, "session.create");
  assert.equal(calls[1]?.op, "node.patchBlocks");
  assert.equal(calls[1]?.sessionHeader, "sess-1");
  assert.equal(calls[2]?.op, "session.fail");
  assert.equal(calls[2]?.body["sessionId"], "sess-1");
  assert.equal(calls[2]?.body["errorMessage"], "Version mismatch");
  assert.equal(calls[2]?.body["failedOp"], "node.patchBlocks");
});

test("SynoClient.searchAndPatch searches hits, transforms docs, skips untouched, patches modified", async () => {
  const patchedPayloads: Array<Record<string, unknown>> = [];

  const client = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "tok",
    fetch: async (url, init) => {
      const op = String(url).split("/api/ops/")[1];
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

      if (op === "search") {
        return jsonResponse({
          hits: [
            {
              nodeId: "doc-1",
              title: "Guide A",
              spaceId: "sp-1",
              updatedAt: "2026-01-01T00:00:00Z",
              snippet: "old term",
              blockId: "b1",
              matchIn: "body",
            },
            {
              nodeId: "doc-2",
              title: "Guide B",
              spaceId: "sp-1",
              updatedAt: "2026-01-01T00:00:00Z",
              snippet: "already new",
              blockId: "b2",
              matchIn: "body",
            },
          ],
        });
      }
      if (op === "node.get") {
        const id = String(body["nodeId"]);
        return jsonResponse({
          node: {
            id,
            type: "doc",
            title: id === "doc-1" ? "Guide A" : "Guide B",
            spaceId: "sp-1",
            parentId: null,
            props: {},
            reviewState: "draft",
            createdBy: "u1",
            updatedBy: "u1",
            updatedAt: "2026-01-02T12:00:00.000Z",
          },
          doc: {
            version: 1,
            root: ["b1"],
            blocks: {
              b1: {
                id: "b1",
                type: "paragraph",
                content: [{ type: "text", text: id === "doc-1" ? "Use v1 API" : "Use v2 API" }],
                props: {},
                author: "u1",
                children: [],
              },
            },
          },
          text: id === "doc-1" ? "Use v1 API" : "Use v2 API",
        });
      }
      if (op === "node.patchBlocks") {
        patchedPayloads.push(body);
        return jsonResponse({
          node: { id: body["nodeId"], title: "Guide A" },
          diff: { added: [], removed: [], changed: ["b1"], before: 1, after: 1 },
          changeId: "chg-101",
        });
      }
      throw new Error(`Unexpected op ${op}`);
    },
  });

  const summary = await client.searchAndPatch(
    "v1 API",
    (doc) => {
      if (!doc.text.includes("v1 API")) return null;
      return [{ op: "update", blockId: "b1", text: doc.text.replace("v1 API", "v2 API") }];
    },
    "Upgrade references from v1 API to v2 API",
  );

  assert.equal(summary.matched, 2);
  assert.equal(summary.patched.length, 1);
  assert.equal(summary.patched[0]?.nodeId, "doc-1");
  assert.equal(summary.patched[0]?.changeId, "chg-101");
  assert.deepEqual(summary.skipped, ["doc-2"]);
  assert.equal(patchedPayloads.length, 1);
  assert.equal(patchedPayloads[0]?.["rationale"], "Upgrade references from v1 API to v2 API");
  assert.equal(patchedPayloads[0]?.["expectedUpdatedAt"], "2026-01-02T12:00:00.000Z");
});

test("SynoClient.searchAndPatch reports pending proposals separately from applied patches", async () => {
  const proposal = { id: "proposal-1", status: "pending_approval", riskClass: 2, baseRisk: 1, riskReasons: [], message: "Awaiting approval" };
  const client = new SynoClient({
    baseUrl: "https://syno.example.com", token: "tok",
    fetch: async (url) => {
      switch (String(url).split("/api/ops/")[1]) {
        case "search": return jsonResponse({ hits: [{ nodeId: "doc-1", title: "Guide" }] });
        case "node.get": return jsonResponse({ node: { id: "doc-1" }, doc: null, text: "old" });
        case "node.patchBlocks": return jsonResponse({ proposal });
        default: throw new Error("Unexpected operation");
      }
    },
  });
  const result = await client.searchAndPatch("old", () => [{ op: "delete", blockId: "b1" }], "Cleanup");
  assert.deepEqual(result.patched, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.pending, [{ nodeId: "doc-1", proposal }]);
});

test("SynoClient exchangeAgentToken, fetchOpenApi, queryNodes, packContext, and task helpers", async () => {
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];

  const client = new SynoClient({
    baseUrl: "https://syno.example.com",
    token: "human_pat",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ method: init?.method ?? "GET", path: url.pathname, body });

      if (url.pathname === "/api/auth/agent-token") {
        return jsonResponse({
          access_token: "syno_oat_shortlived",
          token_type: "Bearer",
          expires_in: 900,
          expires_at: "2026-12-09T16:00:00.000Z",
          credential_id: "cred-1",
          agent_id: "agent-1",
          resource: "https://syno.example.com/mcp",
          scope: "mcp:tools act:human-1",
          act_by: "human-1",
        });
      }
      if (url.pathname === "/api/openapi.json") {
        return jsonResponse({ openapi: "3.1.0", paths: { "/api/ops/node.get": {} } });
      }
      if (url.pathname === "/api/ops/node.query") {
        return jsonResponse({ items: [{ id: "q1" }], total: 1, nextCursor: null });
      }
      if (url.pathname === "/api/ops/context.pack") {
        return jsonResponse({ guidelines: [], items: [], estimatedTokens: 120, truncatedCount: 0 });
      }
      if (url.pathname === "/api/ops/agent.dispatchTask") {
        return jsonResponse({ taskId: "t1", status: "queued", delegationDepth: 0 });
      }
      if (url.pathname === "/api/ops/agent.listTasks") {
        return jsonResponse({ tasks: [{ id: "t1", status: "queued" }] });
      }
      if (url.pathname === "/api/ops/agent.updateTask") {
        return jsonResponse({ task: { id: "t1", status: "completed" } });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    },
  });

  const tok = await client.exchangeAgentToken({
    agentId: "agent-1",
    ttlSeconds: 900,
    actByPrincipalId: "human-1",
  });
  assert.equal(tok.access_token, "syno_oat_shortlived");
  assert.equal(tok.act_by, "human-1");

  const openapi = await client.fetchOpenApi();
  assert.equal(openapi["openapi"], "3.1.0");

  const q = await client.queryNodes({ spaceIds: ["sp-1"], types: ["doc"], tag: "sdk" });
  assert.equal(q.items[0]?.id, "q1");
  assert.equal(q.total, 1);

  const ctx = await client.packContext({ query: "rate limit", tokenBudget: 2000 });
  assert.equal(ctx.estimatedTokens, 120);

  const dispatched = await client.dispatchTask({
    agentId: "agent-1",
    instruction: "Review PR notes",
    spaceId: "sp-1",
  });
  assert.equal(dispatched.taskId, "t1");

  const listed = await client.listTasks({ mine: true });
  assert.equal(listed.tasks.length, 1);

  const updated = await client.updateTask({ taskId: "t1", status: "completed", progressPercent: 100 });
  assert.equal(updated.task.status, "completed");

  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.path}`),
    [
      "POST /api/auth/agent-token",
      "GET /api/openapi.json",
      "POST /api/ops/node.query",
      "POST /api/ops/context.pack",
      "POST /api/ops/agent.dispatchTask",
      "POST /api/ops/agent.listTasks",
      "POST /api/ops/agent.updateTask",
    ],
  );
});

/* ------------------------- SynoMcpAppGuest Tests ------------------------- */

function createMockIframeChannel(expectedOrigin = "https://syno.example.com") {
  const listeners = new Set<(event: McpAppMessageEvent) => void>();
  const sentToHost: Array<{ message: unknown; targetOrigin: string }> = [];

  const parentTarget: McpAppPostMessageTarget = {
    postMessage(message: unknown, targetOrigin: string) {
      sentToHost.push({ message, targetOrigin });
    },
  };

  const messageSource: McpAppMessageSource = {
    parent: parentTarget,
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };

  const deliverFromHost = (
    data: unknown,
    opts: { origin?: string; source?: unknown } = {},
  ) => {
    const event: McpAppMessageEvent = {
      data,
      origin: opts.origin ?? expectedOrigin,
      source: opts.source !== undefined ? opts.source : parentTarget,
    };
    for (const listener of listeners) {
      listener(event);
    }
  };

  return { parentTarget, messageSource, sentToHost, deliverFromHost, listeners };
}

test("SynoMcpAppGuest JSON-RPC round-trip: syno/init, concurrent syno/callOp, syno/resize, notifications", async () => {
  const channel = createMockIframeChannel("https://syno.example.com");
  const guest = new SynoMcpAppGuest({
    hostOrigin: "https://syno.example.com",
    timeoutMs: 200,
    appInfo: { name: "kanban-widget", version: "1.0.0" },
    parentTarget: channel.parentTarget,
    messageSource: channel.messageSource,
  });

  // 1. syno/init
  const initPromise = guest.init();
  assert.equal(channel.sentToHost.length, 1);
  assert.equal(channel.sentToHost[0]?.targetOrigin, "https://syno.example.com");
  const initReq = channel.sentToHost[0]!.message as JsonRpcRequest;
  assert.equal(initReq.jsonrpc, "2.0");
  assert.equal(initReq.method, "syno/init");
  channel.deliverFromHost({
    jsonrpc: "2.0",
    id: initReq.id,
    result: { workspaceId: "ws-1", nodeId: "doc-1", theme: "dark", allowedOps: ["node.get"] },
  });
  const ctx = await initPromise;
  assert.equal(ctx.workspaceId, "ws-1");
  assert.equal(guest.getContext()?.theme, "dark");

  // 2. Concurrent out-of-order syno/callOp correlation
  const p1 = guest.callOp<{ id: string }>("node.get", { nodeId: "n1" });
  const p2 = guest.callOp<{ spaces: string[] }>("space.list");
  const req1 = channel.sentToHost[1]!.message as JsonRpcRequest;
  const req2 = channel.sentToHost[2]!.message as JsonRpcRequest;
  assert.equal(req1.method, "syno/callOp");
  assert.deepEqual(req1.params, { op: "node.get", input: { nodeId: "n1" } });

  // Reply to req2 before req1
  channel.deliverFromHost({ jsonrpc: "2.0", id: req2.id, result: { spaces: ["sp1"] } });
  channel.deliverFromHost({ jsonrpc: "2.0", id: req1.id, result: { id: "n1" } });
  assert.deepEqual(await p2, { spaces: ["sp1"] });
  assert.deepEqual(await p1, { id: "n1" });

  // 3. syno/resize (request + notifyOnly)
  const resizePromise = guest.resize({ height: 480.4, width: 640 });
  const resizeReq = channel.sentToHost[3]!.message as JsonRpcRequest;
  assert.equal(resizeReq.method, "syno/resize");
  assert.deepEqual(resizeReq.params, { height: 480, width: 640 });
  channel.deliverFromHost({ jsonrpc: "2.0", id: resizeReq.id, result: { ok: true } });
  await resizePromise;

  await guest.resize({ height: 520 }, { notifyOnly: true });
  const resizeNotif = channel.sentToHost[4]!.message as Record<string, unknown>;
  assert.equal(resizeNotif["method"], "syno/resize");
  assert.equal("id" in resizeNotif, false);

  // 4. Host -> Guest notifications
  const themes: unknown[] = [];
  const off = guest.onNotification("syno/themeChanged", (p) => themes.push(p));
  channel.deliverFromHost({ jsonrpc: "2.0", method: "syno/themeChanged", params: { theme: "light" } });
  off();
  channel.deliverFromHost({ jsonrpc: "2.0", method: "syno/themeChanged", params: { theme: "dark" } });
  assert.deepEqual(themes, [{ theme: "light" }]);

  guest.dispose();
  assert.equal(channel.listeners.size, 0);
});

test("SynoMcpAppGuest enforces strict origin, source, envelope validation, error propagation, and timeouts", async () => {
  const channel = createMockIframeChannel("https://syno.example.com");
  const guest = new SynoMcpAppGuest({
    hostOrigin: "https://syno.example.com",
    timeoutMs: 30,
    parentTarget: channel.parentTarget,
    messageSource: channel.messageSource,
  });

  // 1. Spoofed origin, spoofed source, and malformed envelopes must be ignored until valid reply arrives
  const pending = guest.callOp<{ ok: boolean }>("node.get", { nodeId: "n1" }, { timeoutMs: 200 });
  const req = channel.sentToHost[0]!.message as JsonRpcRequest;

  // Wrong origin
  channel.deliverFromHost(
    { jsonrpc: "2.0", id: req.id, result: { ok: false, evil: true } },
    { origin: "https://evil.example.com" },
  );
  // Wrong source
  channel.deliverFromHost(
    { jsonrpc: "2.0", id: req.id, result: { ok: false, evil: true } },
    { source: {} },
  );
  // Malformed: both result and error
  channel.deliverFromHost({
    jsonrpc: "2.0",
    id: req.id,
    result: { ok: false },
    error: { code: -32000, message: "bad" },
  });
  // Malformed: wrong jsonrpc version
  channel.deliverFromHost({ jsonrpc: "1.0", id: req.id, result: { ok: false } });
  assert.equal(guest.pendingCount, 1, "invalid envelopes must not settle pending request");

  // Valid response settles properly
  channel.deliverFromHost({ jsonrpc: "2.0", id: req.id, result: { ok: true } });
  assert.deepEqual(await pending, { ok: true });

  // 2. Host JSON-RPC error propagates as McpAppBridgeError
  const errPromise = guest.callOp("node.delete", { nodeId: "n1" }, { timeoutMs: 200 });
  const errReq = channel.sentToHost[1]!.message as JsonRpcRequest;
  channel.deliverFromHost({
    jsonrpc: "2.0",
    id: errReq.id,
    error: { code: -32003, message: "Operation not allowed by MCP App manifest", data: { op: "node.delete" } },
  });
  await assert.rejects(
    () => errPromise,
    (err: unknown) => {
      assert.ok(err instanceof McpAppBridgeError);
      assert.equal(err.code, -32003);
      assert.equal(err.method, "syno/callOp");
      assert.deepEqual(err.data, { op: "node.delete" });
      return true;
    },
  );

  // 3. Timeout rejects with -32001
  await assert.rejects(
    () => guest.callOp("search", { query: "slow" }, { timeoutMs: 15 }),
    (err: unknown) => {
      assert.ok(err instanceof McpAppBridgeError);
      assert.equal(err.code, -32001);
      assert.equal(guest.pendingCount, 0);
      return true;
    },
  );

  // 4. dispose() rejects any in-flight request
  const inflight = guest.callOp("space.list", {}, { timeoutMs: 5000 });
  guest.dispose();
  await assert.rejects(
    () => inflight,
    (err: unknown) => {
      assert.ok(err instanceof McpAppBridgeError);
      assert.equal(err.code, -32000);
      return true;
    },
  );
});
