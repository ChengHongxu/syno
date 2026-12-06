import { ulid, AppError } from "@syno/shared";
import type { Pool } from "pg";
import type { OperationRegistry, OpContext } from "@syno/operations";
import { isBlockTree } from "@syno/blocks";
import { treeToMarkdown } from "@syno/editor";
import type { PrincipalRow } from "@syno/db";
import type { AgentActivityTracker } from "./presence.js";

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
  resolve: (authHeader: string | undefined) => Promise<McpAuthInfo | null>;
  onExternalDocChange?: OpContext["onExternalDocChange"];
  onExternalMetaChange?: OpContext["onExternalMetaChange"];
  onExternalProposalChange?: OpContext["onExternalProposalChange"];
  presence?: AgentActivityTracker;
}

function assertMcpOAuthScope(
  auth: McpAuthInfo,
  required: "mcp:tools" | "mcp:resources",
): void {
  if (auth.authKind !== "oauth") return;
  const scopes = new Set((auth.scope ?? "").split(/\s+/).filter(Boolean));
  if (!scopes.has(required)) {
    throw new AppError("forbidden", `OAuth 令牌缺少所需权限范围（scope）：${required}`);
  }
}

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const PROTOCOL_VERSION = "2026-07-28";

/**
 * MCP Streamable HTTP（对齐 spec 2026-07-28 无状态协议 + OAuth 2.1 Protected Resource 发现）。
 *
 * 未携带有效凭据访问受保护方法（如 tools/call、resources/read）时，返回 HTTP 401 及
 * WWW-Authenticate: Bearer resource_metadata="..."，引导 MCP 客户端自动走 OAuth 2.1 + DCR 安装授权。
 */
export async function handleMcp(
  body: unknown,
  authHeader: string | undefined,
  deps: McpDeps,
): Promise<{ status: number; body: unknown; wwwAuthenticate?: string }> {
  const requests = Array.isArray(body) ? body : [body];
  const auth = await deps.resolve(authHeader);

  const results: unknown[] = [];
  let unauthorizedHit = false;

  for (const raw of requests) {
    const req = raw as RpcRequest;
    if (!req || typeof req !== "object" || typeof req.method !== "string") {
      results.push(error(req?.id ?? null, -32600, "Invalid Request"));
      continue;
    }
    if (req.method.startsWith("notifications/")) {
      continue;
    }
    const isPublicMethod =
      req.method === "tools/list" ||
      req.method === "initialize" ||
      req.method === "server/discover" ||
      req.method === "ping";

    if (!auth && !isPublicMethod) {
      unauthorizedHit = true;
      results.push(error(req.id ?? null, -32001, "需要认证：请在 Authorization 头提供有效的 PAT 或 OAuth 2.1 Bearer 令牌"));
      continue;
    }
    try {
      results.push(await dispatch(req, auth, deps));
    } catch (e) {
      if (e instanceof AppError) {
        results.push(error(req.id ?? null, -32000, e.message, { code: e.code, details: e.details }));
      } else {
        results.push(error(req.id ?? null, -32603, (e as Error).message));
      }
    }
  }

  if (results.length === 0) return { status: 202, body: null };
  if (unauthorizedHit) {
    const base = (deps.publicBaseUrl ?? deps.mcpResource.replace(/\/mcp$/, "")).replace(/\/$/, "");
    return {
      status: 401,
      wwwAuthenticate: `Bearer realm="syno", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      body: Array.isArray(body) ? results : results[0],
    };
  }
  return { status: 200, body: Array.isArray(body) ? results : results[0] };
}

async function dispatch(
  req: RpcRequest,
  auth: McpAuthInfo | null,
  deps: McpDeps,
): Promise<unknown> {
  switch (req.method) {
    case "initialize": {
      const requested = (req.params?.protocolVersion as string) ?? PROTOCOL_VERSION;
      return ok(req.id ?? null, {
        protocolVersion: requested,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: { name: "syno", title: "同知 Syno", version: "0.1.0" },
        instructions:
          "这是同知 Syno：一个人与 Agent 共享的知识空间。开始工作前先调 principal_whoami 确认权限，" +
          "再调 space_list 与 search 了解上下文。写入正文优先通过 node_patchBlocks 或 node_setBlocks，且必须给出 rationale。" +
          "所有写操作都会写入审计。参考 MCP spec 2026-07-28（无状态，每个请求自带协议版本）。",
      });
    }
    case "server/discover":
      return ok(req.id ?? null, {
        protocolVersions: [PROTOCOL_VERSION],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "syno", version: "0.1.0" },
      });
    case "ping":
      return ok(req.id ?? null, {});
    case "tools/list":
      return ok(req.id ?? null, { tools: deps.registry.toMcpTools() });
    case "tools/call": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      assertMcpOAuthScope(auth, "mcp:tools");
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const opName = deps.registry.mcpNameMap().get(name);
      if (!opName) throw new AppError("not_found", `未知工具: ${name}`);

      const rawSessionId = (req.params?._meta as { sessionId?: unknown } | undefined)?.sessionId;
      let sessionId: string | null = null;
      if (typeof rawSessionId === "string" && rawSessionId.trim()) {
        sessionId = rawSessionId.trim();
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

      const ctx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId,
        pool: deps.pool,
        traceId: ulid(),
        audit: { audited: false },
        onExternalDocChange: deps.onExternalDocChange,
        onExternalMetaChange: deps.onExternalMetaChange,
        onExternalProposalChange: deps.onExternalProposalChange,
      };
      try {
        const result = await deps.registry.execute(opName, args, ctx);
        deps.presence?.record(auth.principal, opName, args, { sessionId });
        if (opName === "session.fail") {
          const failed = result as { session?: { principalId?: string } };
          if (failed.session?.principalId) {
            deps.presence?.clear(auth.principal.workspace_id, failed.session.principalId);
          }
        }
        return ok(req.id ?? null, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        });
      } catch (e) {
        if (e instanceof AppError) {
          return ok(req.id ?? null, {
            content: [{ type: "text", text: `${e.code}: ${e.message}` }],
            isError: true,
          });
        }
        throw e;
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

      const treeMatch = /^syno:\/\/workspace\/([^/]+)\/tree$/.exec(uri);
      if (treeMatch) {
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

      const mdMatch = /^syno:\/\/node\/([^/]+)\/md$/.exec(uri);
      if (mdMatch) {
        const nodeId = mdMatch[1]!;
        const data = (await deps.registry.execute(
          "node.get",
          { nodeId, includeDoc: true },
          ctx,
        )) as { node: { title: string }; doc: unknown };
        deps.presence?.record(auth.principal, "node.get", { nodeId });
        const md = isBlockTree(data.doc) ? treeToMarkdown(data.doc) : "";
        return ok(req.id ?? null, {
          contents: [{ uri, mimeType: "text/markdown", text: `# ${data.node.title}\n\n${md}` }],
        });
      }

      const jsonMatch = /^syno:\/\/node\/([^/]+)\/json$/.exec(uri);
      if (jsonMatch) {
        const nodeId = jsonMatch[1]!;
        const data = await deps.registry.execute("node.get", { nodeId, includeDoc: true }, ctx);
        deps.presence?.record(auth.principal, "node.get", { nodeId });
        return ok(req.id ?? null, {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data) }],
        });
      }

      const schemaMatch = /^syno:\/\/schema\/([^/]+)$/.exec(uri);
      if (schemaMatch) {
        const collectionId = schemaMatch[1]!;
        const data = (await deps.registry.execute(
          "collection.query",
          { collectionId, limit: 1 },
          ctx,
        )) as { fields: unknown[]; total: number };
        return ok(req.id ?? null, {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify({ collectionId, fields: data.fields, total: data.total }),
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
