import {
  JSONRPC_VERSION,
  MCP_APP_EXTENSION_ID,
  MCP_APP_PROTOCOL_VERSION,
  type JsonRpcErrorObject,
  type McpAppMessageEvent,
  type McpAppPostMessageTarget,
} from "@syno/sdk/mcp-app";
import { clampWidgetHeight } from "@syno/editor";

export const DEFAULT_STRICT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export function buildWidgetDocument(html: string, csp: string): string {
  const policy = (csp.trim() || DEFAULT_STRICT_CSP)
    .replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // The parser installs the host's policy before any guest-controlled markup.
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${html}`;
}

export type WidgetInvocation = { op: string; input: Record<string, unknown> } | { tool: string; arguments: Record<string, unknown> };
export interface WidgetConfirmation {
  request: WidgetInvocation;
  resolve(approved: boolean): void;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

interface HostOptions {
  window: McpAppPostMessageTarget;
  appId: string;
  allowedOps: readonly string[];
  remoteTools: boolean;
  context(): { theme: "light" | "dark"; locale: string; workspaceId?: string; spaceId?: string | null; nodeId?: string | null };
  resize(height: number): void;
  invoke(request: WidgetInvocation, confirmed: boolean): Promise<unknown>;
  requiresConfirmation(error: unknown): boolean;
  confirm(confirmation: WidgetConfirmation): void;
}

export function createMcpAppHost(options: HostOptions) {
  let active = true;
  let initialized = false;
  let loadGeneration = 0;
  let initialLoad = true;
  let confirming: WidgetConfirmation | null = null;
  let opaqueOrigin: { isSameOrigin(other: unknown): boolean } | undefined;
  const originApi = (globalThis as { Origin?: { from(event: unknown): typeof opaqueOrigin } }).Origin;

  async function receive(event: McpAppMessageEvent): Promise<void> {
    if (!active || event.source !== options.window || event.origin !== "null") return;
    const message = asObject(event.data);
    if (!message || message.jsonrpc !== JSONRPC_VERSION || typeof message.method !== "string") return;
    const method = message.method;
    const id = typeof message.id === "string" || (typeof message.id === "number" && Number.isFinite(message.id)) ? message.id : null;
    const params = asObject(message.params) ?? {};
    const isInit = method === "syno/init" || method === "ui/initialize";
    if (originApi) {
      try {
        const sender = originApi.from(event);
        if (opaqueOrigin && !opaqueOrigin.isSameOrigin(sender)) return;
        if (isInit) opaqueOrigin = sender;
      } catch { return; }
    }
    const generation = loadGeneration;
    const isCurrent = () => active && generation === loadGeneration;
    const send = (payload: { result: unknown } | { error: JsonRpcErrorObject }) => {
      if (isCurrent() && id !== null) options.window.postMessage({ jsonrpc: JSONRPC_VERSION, id, ...payload }, "*");
    };
    const fail = (code: number, text: string) => send({ error: { code, message: text } });
    if (isInit) {
      if (id === null) return;
      initialized = true;
      const hostContext = options.context();
      send({ result: {
        ...hostContext,
        protocolVersion: MCP_APP_PROTOCOL_VERSION,
        extensionId: MCP_APP_EXTENSION_ID,
        hostInfo: { name: "Syno", version: "0.1.0" },
        hostCapabilities: { ...(options.remoteTools ? { serverTools: {} } : {}), syno: { callOp: true, resize: true } },
        appId: options.appId,
        allowedOps: options.allowedOps,
        hostContext,
      } });
      return;
    }
    if (!initialized) { fail(-32000, "请先初始化 MCP App"); return; }
    if (method === "ui/notifications/initialized") return;
    if (method === "syno/resize" || method === "ui/notifications/size-changed") {
      if (typeof params.height !== "number" || !Number.isFinite(params.height) || params.height <= 0) {
        fail(-32602, "无效的组件高度");
        return;
      }
      const height = clampWidgetHeight(params.height);
      options.resize(height);
      send({ result: { height } });
      return;
    }
    if (id === null) return;

    let request: WidgetInvocation;
    if (method === "syno/callOp") {
      const op = typeof params.op === "string" ? params.op.trim() : "";
      if (!op) { fail(-32602, "缺少 Syno 操作名称"); return; }
      if (!options.allowedOps.includes(op)) { fail(-32003, `操作 ${op} 未获当前组件授权`); return; }
      request = { op, input: asObject(params.input) ?? {} };
    } else if (method === "tools/call") {
      const tool = typeof params.name === "string" ? params.name.trim() : "";
      if (!tool) { fail(-32602, "缺少远端 MCP 工具名称"); return; }
      if (!options.remoteTools) { fail(-32003, "当前组件没有远端 MCP 工具"); return; }
      request = { tool, arguments: asObject(params.arguments) ?? {} };
    } else {
      fail(-32601, "组件协议不支持此方法");
      return;
    }
    const ask = async (): Promise<void> => {
      if (!isCurrent()) return;
      if (confirming) { fail(-32002, "已有操作等待确认"); return; }
      const approved = await new Promise<boolean>((resolve) => {
        confirming = { request, resolve };
        options.confirm(confirming);
      });
      if (!isCurrent()) return;
      confirming = null;
      if (!approved) { fail(-32001, "用户已拒绝执行操作"); return; }
      send({ result: await options.invoke(request, true) });
    };
    try {
      if ("tool" in request) await ask();
      else {
        try { send({ result: await options.invoke(request, false) }); }
        catch (error) {
          if (!options.requiresConfirmation(error)) throw error;
          await ask();
        }
      }
    } catch (error) {
      fail(-32000, error instanceof Error ? error.message : "操作执行失败");
    }
  }

  return {
    receive,
    onLoad() {
      // The first document may initialize from a script before its load event.
      if (initialLoad) {
        initialLoad = false;
        return false;
      }
      loadGeneration += 1;
      initialized = false;
      opaqueOrigin = undefined;
      confirming?.resolve(false);
      confirming = null;
      return true;
    },
    dispose() {
      active = false;
      confirming?.resolve(false);
    },
  };
}
