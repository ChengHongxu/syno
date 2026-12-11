/**
 * @syno/sdk — MCP App (SEP-1865 / io.modelcontextprotocol/ui) Guest SDK.
 *
 * Designed for third-party widgets running inside sandboxed `ui://` iframes hosted by Syno.
 * Uses structural window/postMessage interfaces so it compiles cleanly in both Browser DOM
 * and Node-only TypeScript environments with zero runtime dependencies.
 */

export const JSONRPC_VERSION = "2.0" as const;
export const MCP_APP_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APP_PROTOCOL_VERSION = "2026-01-26" as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

/** Minimal structural subset of a parent Window / MessagePort target. */
export interface McpAppPostMessageTarget {
  postMessage(message: unknown, targetOrigin: string): void;
}

/** Minimal structural subset of a browser MessageEvent. */
export interface McpAppMessageEvent {
  data: unknown;
  origin?: string;
  source?: unknown;
}

/** Minimal structural subset of a Window event target. */
export interface McpAppMessageSource {
  addEventListener(type: "message", listener: (event: McpAppMessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: McpAppMessageEvent) => void): void;
  parent?: McpAppPostMessageTarget | null;
}

export interface SynoMcpAppInitParams {
  appInfo?: {
    name: string;
    version: string;
  };
  capabilities?: Record<string, unknown>;
}

export interface SynoMcpAppInitResult {
  protocolVersion?: string;
  extensionId?: string;
  appId?: string;
  workspaceId?: string;
  spaceId?: string | null;
  nodeId?: string | null;
  theme?: string;
  locale?: string;
  allowedOps?: string[];
  hostCapabilities?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SynoMcpAppResizeParams {
  height: number;
  width?: number;
}

export interface SynoMcpAppGuestOptions {
  /**
   * Expected host origin (e.g. "https://syno.example.com").
   * When set to a concrete origin (not "*"), both outgoing `postMessage` targetOrigin
   * and incoming `event.origin` are strictly validated against this value.
   */
  hostOrigin?: string;
  /** Default request timeout in milliseconds (default: 15000). */
  timeoutMs?: number;
  /** Default app metadata included in `syno/init`. */
  appInfo?: { name: string; version: string };
  /** Injectable parent target (defaults to globalThis.window.parent). */
  parentTarget?: McpAppPostMessageTarget;
  /** Injectable event listener source (defaults to globalThis.window). */
  messageSource?: McpAppMessageSource;
}

export class McpAppBridgeError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly method?: string;

  constructor(code: number, message: string, opts: { data?: unknown; method?: string } = {}) {
    super(message);
    this.name = "McpAppBridgeError";
    this.code = code;
    if (opts.data !== undefined) this.data = opts.data;
    if (opts.method !== undefined) this.method = opts.method;
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(this, McpAppBridgeError);
    }
  }
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidRpcId(value: unknown): value is string | number {
  return (
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isValidRpcError(value: unknown): value is JsonRpcErrorObject {
  return (
    isPlainObject(value) &&
    typeof value["code"] === "number" &&
    Number.isFinite(value["code"]) &&
    typeof value["message"] === "string"
  );
}

function getGlobalWindow(): McpAppMessageSource | undefined {
  const g = globalThis as { window?: McpAppMessageSource };
  return g.window;
}

/**
 * Sandboxed `ui://` iframe guest client implementing Syno's SEP-1865 JSON-RPC 2.0
 * `window.parent.postMessage` protocol (`syno/init`, `syno/callOp`, `syno/resize`).
 */
export class SynoMcpAppGuest {
  private readonly hostOrigin: string;
  private readonly timeoutMs: number;
  private readonly defaultAppInfo?: { name: string; version: string };
  private readonly parentTarget: McpAppPostMessageTarget;
  private readonly messageSource: McpAppMessageSource;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly notificationListeners = new Map<string, Set<(params: unknown) => void>>();
  private readonly idPrefix: string;
  private nextId = 1;
  private disposed = false;
  private hostContext: SynoMcpAppInitResult | null = null;
  private readonly boundOnMessage: (event: McpAppMessageEvent) => void;

  constructor(options: SynoMcpAppGuestOptions = {}) {
    const win = options.messageSource ?? getGlobalWindow();
    const parent = options.parentTarget ?? win?.parent ?? undefined;

    if (!win || typeof win.addEventListener !== "function") {
      throw new Error(
        "SynoMcpAppGuest requires a browser window or an explicit messageSource option",
      );
    }
    if (!parent || typeof parent.postMessage !== "function") {
      throw new Error(
        "SynoMcpAppGuest requires window.parent or an explicit parentTarget option",
      );
    }

    const rawOrigin = options.hostOrigin?.trim();
    if (rawOrigin && rawOrigin !== "*" && !/^https?:\/\/[^/\s]+$/i.test(rawOrigin)) {
      throw new Error(`Invalid hostOrigin: "${rawOrigin}". Expected an http(s) origin or "*".`);
    }

    this.hostOrigin = rawOrigin || "*";
    this.timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? 15_000));
    this.defaultAppInfo = options.appInfo;
    this.parentTarget = parent;
    this.messageSource = win;
    this.idPrefix = `syno-app-${Math.random().toString(36).slice(2, 10)}`;

    this.boundOnMessage = (event: McpAppMessageEvent) => {
      this.handleMessage(event);
    };
    this.messageSource.addEventListener("message", this.boundOnMessage);
  }

  /** Last host context received from `syno/init`, or null before initialization. */
  getContext(): SynoMcpAppInitResult | null {
    return this.hostContext;
  }

  /** Number of currently in-flight JSON-RPC requests. */
  get pendingCount(): number {
    return this.pending.size;
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new McpAppBridgeError(-32000, "SynoMcpAppGuest has been disposed");
    }
  }

  private isTrustedEvent(event: McpAppMessageEvent): boolean {
    // Replies must come from the parent endpoint configured for this bridge.
    if (event.source !== this.parentTarget) {
      return false;
    }
    // 2. Origin check: when a concrete `hostOrigin` is configured, enforce exact match.
    if (this.hostOrigin !== "*") {
      if (typeof event.origin !== "string" || event.origin !== this.hostOrigin) {
        return false;
      }
    }
    return true;
  }

  private handleMessage(event: McpAppMessageEvent): void {
    if (this.disposed) return;
    if (!this.isTrustedEvent(event)) return;

    const payload = event.data;
    if (!isPlainObject(payload) || payload["jsonrpc"] !== JSONRPC_VERSION) {
      return;
    }

    const hasId = "id" in payload && payload["id"] !== undefined && payload["id"] !== null;
    const hasMethod = typeof payload["method"] === "string" && payload["method"].length > 0;

    // Host -> Guest JSON-RPC notification (no id, has method)
    if (!hasId && hasMethod) {
      const method = payload["method"] as string;
      const listeners = this.notificationListeners.get(method);
      if (listeners && listeners.size > 0) {
        for (const listener of listeners) {
          try {
            listener(payload["params"]);
          } catch {
            // Isolate listener errors
          }
        }
      }
      return;
    }

    // Response envelope validation (must have valid id matching a pending request, no method)
    if (!hasId || hasMethod || !isValidRpcId(payload["id"])) {
      return;
    }

    const idKey = String(payload["id"]);
    const pending = this.pending.get(idKey);
    if (!pending) {
      return;
    }

    const hasResult = "result" in payload;
    const hasError = "error" in payload && payload["error"] !== undefined;

    // Strict JSON-RPC 2.0: response MUST contain either `result` or `error`, never both or neither.
    if (hasResult === hasError) {
      return;
    }

    if (hasError) {
      if (!isValidRpcError(payload["error"])) {
        return;
      }
      this.pending.delete(idKey);
      clearTimeout(pending.timer);
      const errObj = payload["error"];
      pending.reject(
        new McpAppBridgeError(errObj.code, errObj.message, {
          data: errObj.data,
          method: pending.method,
        }),
      );
      return;
    }

    this.pending.delete(idKey);
    clearTimeout(pending.timer);
    pending.resolve(payload["result"]);
  }

  /** Send a typed JSON-RPC 2.0 request to the Syno host and await its correlated response. */
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts: { timeoutMs?: number } = {},
  ): Promise<TResult> {
    this.assertActive();
    const cleanMethod = method.trim();
    if (!cleanMethod) {
      return Promise.reject(new McpAppBridgeError(-32600, "JSON-RPC method must be non-empty"));
    }

    const id = `${this.idPrefix}:${this.nextId++}`;
    const timeoutMs = Math.max(1, Math.trunc(opts.timeoutMs ?? this.timeoutMs));

    const envelope: JsonRpcRequest = {
      jsonrpc: JSONRPC_VERSION,
      id,
      method: cleanMethod,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(
          new McpAppBridgeError(-32001, `MCP App request "${cleanMethod}" timed out after ${timeoutMs}ms`, {
            method: cleanMethod,
          }),
        );
      }, timeoutMs);

      this.pending.set(id, {
        method: cleanMethod,
        resolve: (value) => resolve(value as TResult),
        reject,
        timer,
      });

      try {
        this.parentTarget.postMessage(envelope, this.hostOrigin);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          new McpAppBridgeError(
            -32603,
            err instanceof Error ? err.message : String(err),
            { method: cleanMethod, data: err },
          ),
        );
      }
    });
  }

  /** Send a fire-and-forget JSON-RPC 2.0 notification (no response expected). */
  notify(method: string, params?: Record<string, unknown>): void {
    this.assertActive();
    const cleanMethod = method.trim();
    if (!cleanMethod) {
      throw new McpAppBridgeError(-32600, "JSON-RPC notification method must be non-empty");
    }
    const envelope: JsonRpcNotification = {
      jsonrpc: JSONRPC_VERSION,
      method: cleanMethod,
      ...(params !== undefined ? { params } : {}),
    };
    this.parentTarget.postMessage(envelope, this.hostOrigin);
  }

  /** Perform the SEP-1865 `syno/init` handshake with the host and retrieve workspace/node context. */
  async init(
    params: SynoMcpAppInitParams = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<SynoMcpAppInitResult> {
    const appInfo = params.appInfo ?? this.defaultAppInfo;
    const result = await this.request<SynoMcpAppInitResult>(
      "syno/init",
      {
        protocolVersion: MCP_APP_PROTOCOL_VERSION,
        extension: MCP_APP_EXTENSION_ID,
        ...(appInfo ? { appInfo } : {}),
        ...(params.capabilities ? { capabilities: params.capabilities } : {}),
      },
      opts,
    );
    this.hostContext = isPlainObject(result) ? result : {};
    return this.hostContext;
  }

  /** Invoke a Syno governed operation through the host's `syno/callOp` bridge. */
  async callOp<TOutput = unknown>(
    opName: string,
    input: Record<string, unknown> = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<TOutput> {
    const cleanOp = opName.trim();
    if (!cleanOp) {
      throw new McpAppBridgeError(-32602, "opName must be a non-empty string", {
        method: "syno/callOp",
      });
    }
    return this.request<TOutput>(
      "syno/callOp",
      {
        op: cleanOp,
        input,
      },
      opts,
    );
  }

  /** Invoke a tool on the remote MCP Server registered for this widget. */
  callTool<TResult = unknown>(
    name: string,
    args: Record<string, unknown> = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<TResult> {
    return this.request<TResult>("tools/call", { name, arguments: args }, opts);
  }

  /** Request host container resize via `syno/resize`. */
  async resize(
    dimensions: SynoMcpAppResizeParams,
    opts: { notifyOnly?: boolean; timeoutMs?: number } = {},
  ): Promise<void> {
    if (!Number.isFinite(dimensions.height) || dimensions.height <= 0) {
      throw new McpAppBridgeError(-32602, "resize height must be a positive finite number", {
        method: "syno/resize",
      });
    }
    if (
      dimensions.width !== undefined &&
      (!Number.isFinite(dimensions.width) || dimensions.width <= 0)
    ) {
      throw new McpAppBridgeError(-32602, "resize width must be a positive finite number", {
        method: "syno/resize",
      });
    }

    const params: Record<string, unknown> = {
      height: Math.round(dimensions.height),
      ...(dimensions.width !== undefined ? { width: Math.round(dimensions.width) } : {}),
    };

    if (opts.notifyOnly) {
      this.notify("syno/resize", params);
      return;
    }
    await this.request("syno/resize", params, opts);
  }

  /** Subscribe to incoming host-to-guest JSON-RPC notifications (returns unsubscribe fn). */
  onNotification(method: string, handler: (params: unknown) => void): () => void {
    this.assertActive();
    let set = this.notificationListeners.get(method);
    if (!set) {
      set = new Set();
      this.notificationListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      const current = this.notificationListeners.get(method);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.notificationListeners.delete(method);
      }
    };
  }

  /** Detach the message listener and reject all pending requests. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.messageSource.removeEventListener("message", this.boundOnMessage);
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        new McpAppBridgeError(-32000, `SynoMcpAppGuest disposed while "${pending.method}" was pending`, {
          method: pending.method,
        }),
      );
      this.pending.delete(id);
    }
    this.notificationListeners.clear();
  }
}
