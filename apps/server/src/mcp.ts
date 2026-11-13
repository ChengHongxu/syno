import { ulid, AppError } from "@syno/shared";
import type { Pool } from "pg";
import type { OperationRegistry, OpContext } from "@syno/operations";
import { mcpToolName } from "@syno/operations";
import type { PrincipalRow } from "@syno/db";

export interface McpDeps {
  registry: OperationRegistry;
  pool: Pool;
  mcpResource: string;
  resolve: (authHeader: string | undefined) => Promise<{ principal: PrincipalRow; credentialId: string } | null>;
}

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const PROTOCOL_VERSION = "2026-07-28";

/**
 * MCP Streamable HTTP。
 *
 * 实现的是 spec 2026-07-28 的形状：无状态——没有 initialize 之外的会话，
 * 每个请求自带协议版本。同时保留 initialize 以兼容仍按旧版本握手的客户端。
 */
export async function handleMcp(body: unknown, authHeader: string | undefined, deps: McpDeps) {
  const requests = Array.isArray(body) ? body : [body];
  const auth = await deps.resolve(authHeader);

  // 工具列表不需要身份，其余需要
  const results: unknown[] = [];
  for (const raw of requests) {
    const req = raw as RpcRequest;
    if (!req || typeof req !== "object" || typeof req.method !== "string") {
      results.push(error(req?.id ?? null, -32600, "Invalid Request"));
      continue;
    }
    if (req.method.startsWith("notifications/")) {
      // 通知不返回响应体
      continue;
    }
    if (!auth && req.method !== "tools/list" && req.method !== "initialize" && req.method !== "ping") {
      results.push(error(req.id ?? null, -32001, "需要认证：请在 Authorization 头提供 Bearer 凭据"));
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
  return { status: 200, body: Array.isArray(body) ? results : results[0] };
}

async function dispatch(
  req: RpcRequest,
  auth: { principal: PrincipalRow; credentialId: string } | null,
  deps: McpDeps,
): Promise<unknown> {
  switch (req.method) {
    case "initialize": {
      const requested = (req.params?.protocolVersion as string) ?? PROTOCOL_VERSION;
      return ok(req.id ?? null, {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "syno", title: "同知 Syno", version: "0.1.0" },
        instructions:
          "这是同知 Syno：一个人与 Agent 共享的知识空间。开始工作前先调 principal_whoami 确认权限，" +
          "再调 space_list 与 search 了解上下文。写入正文只能通过 node_setBlocks，且必须给出 rationale。" +
          "所有写操作都会写入审计。参考 MCP spec 2026-07-28（无状态，每个请求自带协议版本）。",
      });
    }
    case "server/discover":
      return ok(req.id ?? null, {
        protocolVersions: [PROTOCOL_VERSION],
        capabilities: { tools: {} },
        serverInfo: { name: "syno", version: "0.1.0" },
      });
    case "ping":
      return ok(req.id ?? null, {});
    case "tools/list":
      return ok(req.id ?? null, { tools: deps.registry.toMcpTools() });
    case "tools/call": {
      if (!auth) throw new AppError("unauthorized", "需要认证");
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const opName = deps.registry.mcpNameMap().get(name);
      if (!opName) throw new AppError("not_found", `未知工具: ${name}`);
      const ctx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId: (req.params?._meta as { sessionId?: string } | undefined)?.sessionId ?? null,
        pool: deps.pool,
        traceId: ulid(),
        audit: { audited: false },
      };
      try {
        const result = await deps.registry.execute(opName, args, ctx);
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
    case "resources/list":
      return ok(req.id ?? null, { resources: [] });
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
