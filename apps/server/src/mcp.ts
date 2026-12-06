import { ulid, AppError } from "@syno/shared";
import type { Pool } from "pg";
import {
  assertAccess,
  type EmbeddingProviderLike,
  type OpContext,
  type OperationRegistry,
} from "@syno/operations";
import { isBlockTree } from "@syno/blocks";
import { treeToMarkdown } from "@syno/editor";
import type { PrincipalRow } from "@syno/db";
import type { AgentActivityTracker } from "./presence.js";
import { getMcpPrompt, listMcpPrompts } from "./mcp-prompts.js";
import { parseMcpResourceUri, type McpSessionHub } from "./mcp-sessions.js";

export interface McpAuthInfo {
  principal: PrincipalRow;
  credentialId: string;
  authKind?: "pat" | "oauth" | "session";
  scope?: string;
}

export interface McpDeps {
  registry: OperationRegistry;
  pool: Pool;
  mcpResource: string;
  publicBaseUrl?: string;
  sessionId?: string | null;
  sessions?: McpSessionHub;
  embeddingProvider?: EmbeddingProviderLike | null;
  requestSignal?: AbortSignal;
  resolve: (authHeader: string | undefined) => Promise<McpAuthInfo | null>;
  onExternalDocChange?: OpContext["onExternalDocChange"];
  onExternalMetaChange?: OpContext["onExternalMetaChange"];
  onExternalProposalChange?: OpContext["onExternalProposalChange"];
  onToolSuccess?: (workspaceId: string, opName: string, args: Record<string, unknown>, result: unknown) => void;
  onProgress?: (notification: {
    jsonrpc: "2.0";
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => void;
  presence?: AgentActivityTracker;
}

function assertMcpOAuthScope(
  auth: McpAuthInfo,
  required: "mcp:tools" | "mcp:resources" | "mcp:prompts",
): void {
  if (auth.authKind !== "oauth") return;
  const scopes = new Set((auth.scope ?? "").split(/\s+/).filter(Boolean));
  if (scopes.has(required)) return;
  if (required === "mcp:prompts" && (scopes.has("mcp:tools") || scopes.has("mcp:resources"))) {
    return;
  }
  throw new AppError("forbidden", `OAuth 令牌缺少所需权限范围（scope）：${required}`);
}

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const PROTOCOL_VERSION = "2026-07-28";

/**
 * MCP Streamable HTTP（对齐 spec 2026-07-28 + OAuth 2.1 + Prompts / Resource 订阅 / 进度与取消）。
 */
export async function handleMcp(
  body: unknown,
  authHeader: string | undefined,
  deps: McpDeps,
): Promise<{ status: number; body: unknown; wwwAuthenticate?: string; sessionId?: string | null }> {
  const requests = Array.isArray(body) ? body : [body];
  const auth = await deps.resolve(authHeader);

  let activeSessionId: string | null = deps.sessionId ?? null;
  const results: unknown[] = [];
  let unauthorizedHit = false;

  for (const raw of requests) {
    const req = raw as RpcRequest;
    if (!req || typeof req !== "object" || typeof req.method !== "string") {
      results.push(error(req?.id ?? null, -32600, "Invalid Request"));
      continue;
    }

    if (req.method === "notifications/cancelled") {
      if (auth) {
        const requestId = req.params?.requestId;
        const reason = typeof req.params?.reason === "string" ? req.params.reason : undefined;
        if (typeof requestId === "string" || typeof requestId === "number") {
          deps.sessions?.cancelInflight(auth.principal.id, requestId, reason);
        }
      }
      continue;
    }

    if (req.method.startsWith("notifications/")) {
      continue;
    }

    const isPublicMethod =
      req.method === "tools/list" ||
      req.method === "prompts/list" ||
      req.method === "initialize" ||
      req.method === "server/discover" ||
      req.method === "ping";

    if (!auth && !isPublicMethod) {
      unauthorizedHit = true;
      results.push(error(req.id ?? null, -32001, "需要认证：请在 Authorization 头提供有效的 PAT 或 OAuth 2.1 Bearer 令牌"));
      continue;
    }

    try {
      const out = await dispatch(req, auth, {
        ...deps,
        sessionId: activeSessionId,
        onSessionAssigned: (sid) => {
          activeSessionId = sid;
        },
      });
      results.push(out);
    } catch (e) {
      if (e instanceof AppError) {
        const rpcCode = e.code === "cancelled" ? -32800 : -32000;
        results.push(error(req.id ?? null, rpcCode, e.message, { code: e.code, details: e.details }));
      } else {
        results.push(error(req.id ?? null, -32603, (e as Error).message));
      }
    }
  }

  if (results.length === 0) {
    return { status: 202, body: null, sessionId: activeSessionId };
  }
  if (unauthorizedHit) {
    const base = (deps.publicBaseUrl ?? deps.mcpResource.replace(/\/mcp$/, "")).replace(/\/$/, "");
    return {
      status: 401,
      wwwAuthenticate: `Bearer realm="syno", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      body: Array.isArray(body) ? results : results[0],
      sessionId: activeSessionId,
    };
  }
  return {
    status: 200,
    body: Array.isArray(body) ? results : results[0],
    sessionId: activeSessionId,
  };
}

function linkAbortSignals(a?: AbortSignal, b?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const combined = new AbortController();
  const listeners: Array<{ src: AbortSignal; fn: () => void }> = [];
  const forward = (src?: AbortSignal) => {
    if (!src) return;
    if (src.aborted) {
      combined.abort(src.reason);
    } else {
      const fn = () => combined.abort(src.reason);
      src.addEventListener("abort", fn, { once: true });
      listeners.push({ src, fn });
    }
  };
  forward(a);
  forward(b);
  return {
    signal: combined.signal,
    cleanup: () => {
      for (const { src, fn } of listeners) {
        src.removeEventListener("abort", fn);
      }
    },
  };
}

async function dispatch(
  req: RpcRequest,
  auth: McpAuthInfo | null,
  deps: McpDeps & { onSessionAssigned?: (id: string) => void },
): Promise<unknown> {
  switch (req.method) {
    case "initialize": {
      if (auth && deps.sessions) {
        const session = deps.sessions.createOrGetSession(auth.principal, deps.sessionId);
        deps.onSessionAssigned?.(session.id);
      }
      const requested = (req.params?.protocolVersion as string) ?? PROTOCOL_VERSION;
      return ok(req.id ?? null, {
        protocolVersion: requested,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: true, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: { name: "syno", title: "同知 Syno", version: "0.1.0" },
        instructions:
          "这是同知 Syno：一个人与 Agent 共享的知识空间。开始工作前先调 principal_whoami 确认权限，" +
          "再调 space_list 与 search（支持关键词与语义 RRF 混合检索）了解上下文。写入正文优先通过 node_patchBlocks 或 node_setBlocks，且必须给出 rationale。" +
          "支持 prompts/list 工作流模板与 resources/subscribe 文档实时变更订阅。参考 MCP spec 2026-07-28。",
      });
    }
    case "server/discover":
      return ok(req.id ?? null, {
        protocolVersions: [PROTOCOL_VERSION],
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: true, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: { name: "syno", version: "0.1.0" },
      });
    case "ping":
      return ok(req.id ?? null, {});
    case "tools/list":
      return ok(req.id ?? null, { tools: deps.registry.toMcpTools() });
    case "prompts/list":
      return ok(req.id ?? null, { prompts: listMcpPrompts() });
    case "prompts/get": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      assertMcpOAuthScope(auth, "mcp:prompts");
      const name = String(req.params?.name ?? "").trim();
      if (!name) throw new AppError("bad_request", "prompts/get 缺少 name 参数");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const prompt = await getMcpPrompt(name, args, auth, {
        registry: deps.registry,
        pool: deps.pool,
      });
      return ok(req.id ?? null, prompt);
    }
    case "tools/call": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      assertMcpOAuthScope(auth, "mcp:tools");
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const opName = deps.registry.mcpNameMap().get(name);
      if (!opName) throw new AppError("not_found", `未知工具: ${name}`);

      const metaObj = (req.params?._meta ?? {}) as {
        sessionId?: unknown;
        progressToken?: unknown;
      };
      let sessionId: string | null = null;
      if (typeof metaObj.sessionId === "string" && metaObj.sessionId.trim()) {
        sessionId = metaObj.sessionId.trim();
        const sRes = await deps.pool.query<{ principal_id: string; status: string }>(
          "select principal_id, status from agent_sessions where id = $1 and workspace_id = $2",
          [sessionId, auth.principal.workspace_id],
        );
        const sRow = sRes.rows[0];
        if (!sRow) throw new AppError("bad_request", "无效的 sessionId：会话不存在");
        if (sRow.principal_id !== auth.principal.id) {
          throw new AppError("forbidden", "禁止将变更归属到他人的 Agent 会话");
        }
        if (sRow.status !== "open") {
          throw new AppError("bad_request", "目标 Agent 会话已关闭或结束，无法继续追加变更");
        }
      }

      const progressToken =
        typeof metaObj.progressToken === "string" || typeof metaObj.progressToken === "number"
          ? metaObj.progressToken
          : null;

      const inflightController = deps.sessions
        ? deps.sessions.registerInflight(auth.principal.id, req.id ?? null, deps.sessionId)
        : new AbortController();
      const { signal, cleanup: cleanupAbort } = linkAbortSignals(
        inflightController.signal,
        deps.requestSignal,
      );

      let customProgressCount = 0;
      const emitProgress = (progress: number, total?: number, message?: string) => {
        if (progressToken !== null) {
          const notification = {
            jsonrpc: "2.0" as const,
            method: "notifications/progress" as const,
            params: {
              progressToken,
              progress,
              ...(total !== undefined ? { total } : {}),
              ...(message !== undefined ? { message } : {}),
            },
          };
          deps.onProgress?.(notification);
          deps.sessions?.sendProgress(deps.sessionId, progressToken, progress, total, message);
        }
        if (message) {
          const targetNodeId = typeof args.nodeId === "string" ? args.nodeId : null;
          deps.presence?.recordProgress(auth.principal, opName, message, {
            nodeId: targetNodeId,
            sessionId,
            progress,
            total,
          });
        }
      };

      const ctx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId,
        pool: deps.pool,
        traceId: ulid(),
        audit: { audited: false },
        embeddingProvider: deps.embeddingProvider,
        signal,
        reportProgress: (progress, total, message) => {
          customProgressCount += 1;
          emitProgress(progress, total, message);
        },
        onExternalDocChange: deps.onExternalDocChange,
        onExternalMetaChange: deps.onExternalMetaChange,
        onExternalProposalChange: deps.onExternalProposalChange,
      };

      try {
        if (progressToken !== null) {
          emitProgress(0, 100, `开始执行 ${opName}`);
        }
        const result = await deps.registry.execute(opName, args, ctx);
        if (progressToken !== null && customProgressCount === 0) {
          emitProgress(100, 100, `已完成 ${opName}`);
        }
        deps.presence?.record(auth.principal, opName, args, { sessionId });
        if (opName === "session.fail") {
          const failed = result as { session?: { principalId?: string } };
          if (failed.session?.principalId) {
            deps.presence?.clear(auth.principal.workspace_id, failed.session.principalId);
          }
        }
        deps.onToolSuccess?.(auth.principal.workspace_id, opName, args, result);
        return ok(req.id ?? null, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        });
      } catch (e) {
        if (e instanceof AppError) {
          if (e.code === "cancelled") {
            throw e;
          }
          return ok(req.id ?? null, {
            content: [{ type: "text", text: `${e.code}: ${e.message}` }],
            isError: true,
          });
        }
        throw e;
      } finally {
        cleanupAbort();
        deps.sessions?.unregisterInflight(auth.principal.id, req.id ?? null);
      }
    }
    case "resources/list": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      assertMcpOAuthScope(auth, "mcp:resources");
      return ok(req.id ?? null, {
        resources: [
          {
            uri: `syno://workspace/${auth.principal.workspace_id}/tree`,
            name: "工作空间结构树",
            description: "当前主体有权访问的空间与节点目录投影",
            mimeType: "application/json",
          },
        ],
        resourceTemplates: [
          {
            uriTemplate: "syno://node/{id}/md",
            name: "节点 Markdown 投影",
            mimeType: "text/markdown",
          },
          {
            uriTemplate: "syno://node/{id}/json",
            name: "节点块树 JSON",
            mimeType: "application/json",
          },
          {
            uriTemplate: "syno://schema/{collectionId}",
            name: "集合字段 Schema",
            mimeType: "application/json",
          },
        ],
      });
    }
    case "resources/subscribe": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      assertMcpOAuthScope(auth, "mcp:resources");
      if (!deps.sessions) throw new AppError("internal", "服务端未启用 MCP 订阅会话");
      const uri = String(req.params?.uri ?? "").trim();
      const parsed = parseMcpResourceUri(uri);
      if (!parsed) {
        throw new AppError("bad_request", `未知或不支持订阅的资源 URI: ${uri}`);
      }

      const client = await deps.pool.connect();
      try {
        if (parsed.kind === "workspace_tree") {
          if (parsed.workspaceId !== auth.principal.workspace_id) {
            throw new AppError("forbidden", "禁止跨工作空间订阅目录树");
          }
          await assertAccess(client, auth.principal, "viewer", {
            type: "workspace",
            id: parsed.workspaceId,
            anyScope: true,
          });
        } else if (parsed.kind === "node") {
          await assertAccess(client, auth.principal, "viewer", {
            type: "node",
            id: parsed.nodeId,
          });
        } else {
          await assertAccess(client, auth.principal, "viewer", {
            type: "node",
            id: parsed.collectionId,
          });
        }
      } finally {
        client.release();
      }

      const session = deps.sessions.createOrGetSession(auth.principal, deps.sessionId);
      deps.onSessionAssigned?.(session.id);
      deps.sessions.subscribe(session.id, auth.principal.id, uri);
      return ok(req.id ?? null, {});
    }
    case "resources/unsubscribe": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      assertMcpOAuthScope(auth, "mcp:resources");
      if (!deps.sessions) throw new AppError("internal", "服务端未启用 MCP 订阅会话");
      const uri = String(req.params?.uri ?? "").trim();
      if (!uri) throw new AppError("bad_request", "resources/unsubscribe 缺少 uri 参数");
      if (deps.sessionId) {
        deps.sessions.unsubscribe(deps.sessionId, auth.principal.id, uri);
      }
      return ok(req.id ?? null, {});
    }
    case "resources/read": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      assertMcpOAuthScope(auth, "mcp:resources");
      const uri = String(req.params?.uri ?? "");
      const ctx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId: null,
        pool: deps.pool,
        traceId: ulid(),
        audit: { audited: false },
      };

      const parsed = parseMcpResourceUri(uri);
      if (parsed?.kind === "workspace_tree") {
        const spacesRes = (await deps.registry.execute("space.list", {}, ctx)) as {
          spaces: Array<{ id: string; name: string }>;
        };
        const tree = [];
        for (const sp of spacesRes.spaces) {
          const nodesRes = (await deps.registry.execute("node.list", { spaceId: sp.id }, ctx)) as {
            nodes: unknown[];
          };
          tree.push({ space: sp, nodes: nodesRes.nodes });
        }
        return ok(req.id ?? null, {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ tree }) }],
        });
      }

      if (parsed?.kind === "node" && parsed.format === "md") {
        const data = (await deps.registry.execute(
          "node.get",
          { nodeId: parsed.nodeId, includeDoc: true },
          ctx,
        )) as { node: { title: string }; doc: unknown };
        deps.presence?.record(auth.principal, "node.get", { nodeId: parsed.nodeId });
        const md = isBlockTree(data.doc) ? treeToMarkdown(data.doc) : "";
        return ok(req.id ?? null, {
          contents: [{ uri, mimeType: "text/markdown", text: `# ${data.node.title}\n\n${md}` }],
        });
      }

      if (parsed?.kind === "node" && parsed.format === "json") {
        const data = await deps.registry.execute(
          "node.get",
          { nodeId: parsed.nodeId, includeDoc: true },
          ctx,
        );
        deps.presence?.record(auth.principal, "node.get", { nodeId: parsed.nodeId });
        return ok(req.id ?? null, {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data) }],
        });
      }

      if (parsed?.kind === "schema") {
        const data = (await deps.registry.execute(
          "collection.query",
          { collectionId: parsed.collectionId, limit: 1 },
          ctx,
        )) as { fields: unknown[]; total: number };
        return ok(req.id ?? null, {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify({
                collectionId: parsed.collectionId,
                fields: data.fields,
                total: data.total,
              }),
            },
          ],
        });
      }

      throw new AppError("not_found", `未知资源 URI: ${uri}`);
    }
    default:
      throw new AppError("bad_request", `未知方法: ${req.method}`);
  }
}

function ok(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function error(id: string | number | null, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
}
