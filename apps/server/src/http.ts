import Fastify from "fastify";
import { ulid, AppError } from "@syno/shared";
import type { Pool } from "pg";
import type { OperationRegistry, OpContext } from "@syno/operations";
import { resolveBearer } from "./auth.js";
import { readFileBytes } from "@syno/operations";
import { handleMcp } from "./mcp.js";
import { createCollab } from "./collab.js";
import { getSchema } from "@syno/editor";
import type { Config } from "./config.js";

export function buildServer(cfg: Config, pool: Pool, registry: OperationRegistry) {
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });

  // 协作层与 HTTP 共用同一个端口：Fastify 负责 http，Hocuspocus 挂 upgrade
  const collab = createCollab(cfg, { pool, registry, schema: getSchema() });
  app.addHook("onReady", async () => collab.attach(app.server));
  app.addHook("onClose", async () => collab.close());

  const resolve = (h: string | undefined) => resolveBearer(pool, h);

  app.get("/health", async () => ({
    ok: true,
    version: "0.1.0",
    collab: cfg.collabPath,
    documents: collab.hocuspocus.getDocumentsCount(),
  }));

  app.get("/api/openapi.json", async (_req, reply) => {
    reply.header("content-type", "application/json");
    return registry.toOpenApi(cfg.publicBaseUrl);
  });

  app.post("/api/ops/:name", async (req, reply) => {
    const auth = await resolve(req.headers.authorization);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });

    const name = (req.params as { name: string }).name;
    const ctx: OpContext = {
      principal: auth.principal,
      credentialId: auth.credentialId,
      sessionId: (req.headers["x-syno-session"] as string | undefined) ?? null,
      pool,
      traceId: ulid(),
      audit: { audited: false },
    };
    try {
      const result = await registry.execute(name, req.body, ctx);
      return reply.send(result);
    } catch (e) {
      return sendError(reply, e);
    }
  });

  // 文件下载：<img>/<a> 带不了 Authorization 头，所以前端先用 fetch 取 blob 再展示。
  // 这里仍要求 Bearer —— 文件内容按工作空间隔离。
  app.get("/api/files/:id", async (req, reply) => {
    const auth = await resolve(req.headers.authorization);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    const fileId = (req.params as { id: string }).id;
    const file = await readFileBytes(fileId, auth.principal.workspace_id, (sql, params) =>
      pool.query(sql, params),
    );
    if (!file) return reply.code(404).send({ error: { code: "not_found", message: "文件不存在" } });
    return reply
      .header("content-type", file.mime)
      .header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      .header("cache-control", "private, max-age=31536000, immutable")
      .send(file.data);
  });

  app.post("/mcp", async (req, reply) => {
    const out = await handleMcp(req.body, req.headers.authorization, {
      registry,
      pool,
      mcpResource: cfg.mcpResource,
      resolve,
    });
    if (out.body === null) return reply.code(out.status).send();
    return reply.code(out.status).header("content-type", "application/json").send(out.body);
  });

  app.get("/mcp", async (_req, reply) =>
    reply.code(405).send({ error: { code: "bad_request", message: "MCP 仅支持 POST" } }),
  );

  app.setErrorHandler((err, _req, reply) => sendError(reply, err));

  return { app, collab };
}

function sendError(reply: import("fastify").FastifyReply, e: unknown) {
  if (e instanceof AppError) {
    return reply.code(e.httpStatus).send({
      error: { code: e.code, message: e.message, details: e.details ?? null },
    });
  }
  const err = e as { statusCode?: number; message?: string };
  const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
  return reply.code(status).send({
    error: { code: status >= 500 ? "internal" : "bad_request", message: err.message ?? "未知错误" },
  });
}
