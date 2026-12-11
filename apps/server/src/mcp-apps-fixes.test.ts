import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https, { type RequestOptions } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { buildMcpAppCsp, mcpAppInvokeOp } from "../../../packages/operations/src/ops/mcp-apps.js";

type AppContext = Parameters<typeof mcpAppInvokeOp.execute>[1];
const context = { principal: { id: "human-1", workspace_id: "ws-1", kind: "human" } } as AppContext;

test("MCP Apps authorize local operations and remote tools independently", async () => {
  const client = { query: async () => ({ rows: [{ id: "app-1", enabled: true, allowed_ops: [], server_url: "https://example.com/mcp", granted_principal_id: null }] }) } as unknown as PoolClient;
  const local = mcpAppInvokeOp.input.parse({ appId: "app-1", op: "node.get" });
  await assert.rejects(mcpAppInvokeOp.execute(local, context, client), { code: "forbidden" });
  const tool = mcpAppInvokeOp.input.parse({ appId: "app-1", tool: "summarize" });
  await assert.rejects(mcpAppInvokeOp.execute(tool, context, client), { code: "forbidden", details: { requiresConfirmation: true } });
  assert.equal(mcpAppInvokeOp.input.safeParse({ appId: "app-1", op: "node.get", tool: "summarize" }).success, false);
  assert.doesNotMatch(buildMcpAppCsp({}), /frame-ancestors/);
});

test("remote tool proxy negotiates MCP, forwards the session and returns the tool result", async (t) => {
  const messages: Array<{ method: string; params?: Record<string, unknown>; headers: RequestOptions["headers"] }> = [];
  const address = "https://93.184.216.34/mcp";
  t.mock.method(https, "request", (url: URL, options: RequestOptions, onResponse: (res: unknown) => void) => {
    assert.equal(url.href, address);
    const socket = new EventEmitter();
    return Object.assign(socket, { end(body: string) {
      const request = JSON.parse(body);
      messages.push({ method: request.method, params: request.params, headers: options.headers });
      const result = request.method === "initialize" ? { protocolVersion: "2025-06-18" } : { content: [{ type: "text", text: "summary" }] };
      const envelope = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      const response = Object.assign(Readable.from(request.id ? [envelope] : []), {
        statusCode: request.id ? 200 : 202,
        headers: { "content-type": "application/json", "mcp-session-id": "test-session" },
      });
      onResponse(response);
    } });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const command = mcpAppInvokeOp.input.parse({ appId: "app-1", tool: "summarize", arguments: { text: "note" }, userConfirmed: true });
  const result = await mcpAppInvokeOp.afterCommit!(command, { appId: "app-1", tool: "summarize", result: address }, context);
  assert.deepEqual(messages.map(({ method }) => method), ["initialize", "notifications/initialized", "tools/call"]);
  assert.equal((messages[2]?.headers as Record<string, string>)["mcp-session-id"], "test-session");
  assert.equal((messages[2]?.headers as Record<string, string>)["mcp-protocol-version"], "2025-06-18");
  assert.deepEqual(messages[2]?.params, { name: "summarize", arguments: { text: "note" } });
  assert.deepEqual(result.result, { content: [{ type: "text", text: "summary" }] });
  await assert.rejects(mcpAppInvokeOp.afterCommit!(command, { appId: "app-1", result: "https://127.0.0.1/mcp" }, context), { code: "bad_request" });
});
