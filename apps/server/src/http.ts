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

  // credential.create：返回一次性明文 token，不经 OperationRegistry（op 层无法安全返回明文）
  app.post("/api/credentials", async (req, reply) => {
    const auth = await resolve(req.headers.authorization);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有人类可以创建凭据" } });
    }
    const body = req.body as { agentId?: string; label?: string; expiresInHours?: number };
    const agentId = body.agentId;
    if (!agentId) {
      return reply.code(400).send({ error: { code: "bad_request", message: "agentId 必填" } });
    }
    // 确认 agent 存在且属于同一工作空间，且调用者是其 owner
    const agentRow = await pool.query<{ id: string; owner_id: string }>(
      "select id, owner_id from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [agentId, auth.principal.workspace_id],
    );
    if (!agentRow.rows[0]) {
      return reply.code(404).send({ error: { code: "not_found", message: "Agent 不存在" } });
    }
    if (agentRow.rows[0].owner_id !== auth.principal.id) {
      // 检查是否是工作空间 owner
      const wsOwner = await pool.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      );
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能创建凭据" } });
      }
    }
    const { mintToken } = await import("./auth.js");
    const { token, hash } = mintToken();
    const credId = ulid();
    const expiresAt = body.expiresInHours
      ? new Date(Date.now() + body.expiresInHours * 3600_000)
      : null;
    await pool.query(
      `insert into credentials (id, principal_id, kind, label, token_hash, expires_at)
       values ($1, $2, 'pat', $3, $4, $5)`,
      [credId, agentId, body.label ?? "", hash, expiresAt],
    );
    // 明文只返回一次，客户端必须立即保存
    return reply.send({
      credentialId: credId,
      token,
      expiresAt: expiresAt?.toISOString() ?? null,
      warning: "此 token 仅显示一次，请立即保存",
    });
  });

  // credential.list：列出某个 Agent 的凭据（脱敏，不含 token_hash）
  app.get("/api/credentials", async (req, reply) => {
    const auth = await resolve(req.headers.authorization);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    const agentId = (req.query as { agentId?: string }).agentId;
    if (!agentId) return reply.code(400).send({ error: { code: "bad_request", message: "agentId 必填" } });
    const rows = await pool.query<{
      id: string; label: string; last_used_at: Date | null; expires_at: Date | null; revoked_at: Date | null; created_at: Date;
    }>(
      `select id, label, last_used_at, expires_at, revoked_at, created_at
         from credentials
        where principal_id = $1
        order by created_at desc`,
      [agentId],
    );
    return reply.send({
      credentials: rows.rows.map((r) => ({
        id: r.id,
        label: r.label,
        lastUsedAt: r.last_used_at?.toISOString() ?? null,
        expiresAt: r.expires_at?.toISOString() ?? null,
        revokedAt: r.revoked_at?.toISOString() ?? null,
        createdAt: r.created_at.toISOString(),
        active: !r.revoked_at && (!r.expires_at || r.expires_at > new Date()),
      })),
    });
  });

  // credential.revoke：吊销凭据
  app.delete("/api/credentials/:id", async (req, reply) => {
    const auth = await resolve(req.headers.authorization);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有人类可以吊销凭据" } });
    }
    const credId = (req.params as { id: string }).id;
    // 确认凭据归属工作空间内的 agent，且调用者是其 owner
    const credRow = await pool.query<{ id: string; owner_id: string }>(
      `select cr.id, p.owner_id
         from credentials cr
         join principals p on p.id = cr.principal_id
        where cr.id = $1 and p.workspace_id = $2 and p.kind = 'agent'`,
      [credId, auth.principal.workspace_id],
    );
    if (!credRow.rows[0]) {
      return reply.code(404).send({ error: { code: "not_found", message: "凭据不存在" } });
    }
    if (credRow.rows[0].owner_id !== auth.principal.id) {
      const wsOwner = await pool.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      );
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能吊销凭据" } });
      }
    }
    await pool.query("update credentials set revoked_at = now() where id = $1", [credId]);
    return reply.send({ ok: true, credentialId: credId });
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
