import Fastify from "fastify";
import { ulid, AppError } from "@syno/shared";
import type { Pool } from "pg";
import type { OperationRegistry, OpContext } from "@syno/operations";
import { resolveBearer } from "./auth.js";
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
