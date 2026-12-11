import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MCP_APP_PROTOCOL_VERSION,
  SynoMcpAppGuest,
  type McpAppMessageEvent,
} from "@syno/sdk/mcp-app";
import { buildWidgetDocument, createMcpAppHost, type WidgetConfirmation, type WidgetInvocation } from "./mcp-app-host.ts";

function connect(allowedOps: string[]) {
  const listeners = new Set<(event: McpAppMessageEvent) => void>();
  const calls: Array<{ invocation: WidgetInvocation; confirmed: boolean }> = [];
  const heights: number[] = [];
  let host: ReturnType<typeof createMcpAppHost>;
  let confirm: WidgetConfirmation | null = null;
  const guestWindow = {
    postMessage: (data: unknown) => {
      for (const handle of listeners) handle({ data, origin: "https://syno.example", source: parent });
    },
  };
  const parent = {
    postMessage: (data: unknown) => { void host.receive({ data, origin: "null", source: guestWindow }); },
  };
  const guest = new SynoMcpAppGuest({
    hostOrigin: "https://syno.example", parentTarget: parent,
    messageSource: {
      addEventListener: (_, handle) => { listeners.add(handle); },
      removeEventListener: (_, handle) => { listeners.delete(handle); },
    }, timeoutMs: 1_000,
  });
  host = createMcpAppHost({
    window: guestWindow, allowedOps, appId: "app-1", remoteTools: true,
    context: () => ({ theme: "dark", locale: "zh-CN", spaceId: "space-1" }),
    resize: (height) => heights.push(height),
    confirm: (request) => { confirm = request; },
    requiresConfirmation: (error) => error === "confirm",
    invoke: async (invocation, confirmed) => {
      calls.push({ invocation, confirmed });
      if ("op" in invocation && invocation.op === "node.updateTitle" && !confirmed) throw "confirm";
      return invocation;
    },
  });
  return { guest, host, calls, heights, confirm: () => confirm };
}

test("SDK initializes the host, resizes and settles approved, rejected and remote calls", async (t) => {
  const { guest, host, calls, heights, confirm } = connect(["node.get", "node.updateTitle"]);
  t.after(() => { guest.dispose(); host.dispose(); });
  await assert.rejects(guest.callOp("node.get"), { code: -32000 });
  const context = await guest.init();
  assert.equal(context.protocolVersion, MCP_APP_PROTOCOL_VERSION);
  assert.equal(context.appId, "app-1");
  assert.equal(context.theme, "dark");
  assert.deepEqual(context.allowedOps, ["node.get", "node.updateTitle"]);
  await guest.resize({ height: 350 });
  assert.deepEqual(heights, [350]);
  assert.deepEqual(await guest.callOp("node.get", { nodeId: "doc-1" }), { op: "node.get", input: { nodeId: "doc-1" } });

  const accepted = guest.callOp("node.updateTitle", { title: "New" });
  await Promise.resolve();
  confirm()!.resolve(true);
  assert.deepEqual(await accepted, { op: "node.updateTitle", input: { title: "New" } });
  const rejected = assert.rejects(guest.callOp("node.updateTitle"), { code: -32001 });
  await Promise.resolve();
  confirm()!.resolve(false);
  await rejected;

  const toolCall = guest.callTool("summarize", { source: "report" });
  confirm()!.resolve(true);
  assert.deepEqual(await toolCall, { tool: "summarize", arguments: { source: "report" } });
  assert.equal(calls.filter((call) => call.confirmed).length, 2);
});

test("standard handshake advertises capabilities and empty allowlists deny all Syno calls", async (t) => {
  const { guest, host, calls, heights } = connect([]);
  t.after(() => { guest.dispose(); host.dispose(); });
  const response = await guest.request<{ hostCapabilities: Record<string, unknown>; hostContext: { theme: string } }>(
    "ui/initialize", { protocolVersion: MCP_APP_PROTOCOL_VERSION },
  );
  assert.deepEqual(response.hostCapabilities.serverTools, {});
  assert.equal(response.hostContext.theme, "dark");
  await assert.rejects(guest.callOp("node.get"), { code: -32003 });
  await host.receive({ source: {}, origin: "null", data: { jsonrpc: "2.0", method: "syno/resize", params: { height: 500 } } });
  assert.deepEqual(heights, []);
  assert.deepEqual(calls, []);
});

test("widget CSP is in the host head before any remote HTML", () => {
  const remote = "<!-- Widget metadata --><!doctype html><html><head><title>Widget</title></head><body>Content</body></html>";
  const src = buildWidgetDocument(remote, "default-src 'none'");
  assert.equal(src.slice(0, src.indexOf(remote)), `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">`);
});

test("reloaded guest can initialize before load and keep its resize and confirmation after load", async () => {
  const replies: Array<{ id: string; error?: unknown; result?: unknown }> = [];
  const heights: number[] = [];
  let confirm: WidgetConfirmation | null = null;
  let resolveRead!: (value: unknown) => void;
  let invocations = 0;
  const frame = new EventTarget();
  const source = { postMessage: (message: typeof replies[number]) => replies.push(message) };
  const host = createMcpAppHost({
    window: source, allowedOps: ["node.get"], appId: "app", remoteTools: true,
    context: () => ({ theme: "light", locale: "zh" }), resize: (height) => heights.push(height),
    requiresConfirmation: () => false,
    confirm: (request) => { confirm = request; },
    invoke: () => {
      invocations++;
      return new Promise((resolve) => { resolveRead = resolve; });
    },
  });
  const send = (id: string, method: string, params?: object) => host.receive({
    source, origin: "null", data: { jsonrpc: "2.0", id, method, params },
  });
  const pendingConfirmation = () => confirm;
  await send("init-first", "ui/initialize");
  frame.dispatchEvent(new Event("load"));
  const read = send("read-first", "syno/callOp", { op: "node.get" });
  const tool = send("tool-first", "tools/call", { name: "summary" });
  const oldConfirm = pendingConfirmation();
  assert.ok(oldConfirm);

  await send("init-second", "syno/init");
  assert.equal(pendingConfirmation(), null);
  oldConfirm.resolve(true);
  resolveRead({ private: "first" });
  await Promise.all([read, tool]);
  assert.equal(invocations, 1);

  const newTool = send("tool-second", "tools/call", { name: "summary" });
  const newConfirm = pendingConfirmation();
  assert.ok(newConfirm);
  frame.dispatchEvent(new Event("load"));
  await send("resize-second", "syno/resize", { height: 360 });
  assert.deepEqual(heights, [360]);
  assert.equal(pendingConfirmation(), newConfirm);
  assert.deepEqual(replies.map(({ id }) => id), ["init-first", "init-second", "resize-second"]);
  assert.deepEqual(replies.at(-1), { jsonrpc: "2.0", id: "resize-second", result: { height: 360 } });
  newConfirm.resolve(false);
  await newTool;
  host.dispose();
});
