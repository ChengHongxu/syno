import Fastify from "fastify";
import type { ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { ulid, AppError } from "@syno/shared";
import type { Pool } from "pg";
import { getMigrationStatus, withReadClient, withWorkspaceClient } from "@syno/db";
import type { EmbeddingProviderLike, OperationRegistry, OpContext } from "@syno/operations";
import {
  ACT_SCOPE_PREFIX,
  invalidateAuthCache,
  mintToken,
  OAUTH_ACCESS_PREFIX,
  parseCookieValue,
  resolveBearer,
  SESSION_COOKIE_NAME,
  type ClientMeta,
} from "./auth.js";
import {
  accessSubjects,
  assertAccess,
  assertDelegatedAccess,
  createEmbeddingProvider,
  hasWorkspaceRelation,
  nodeViewerAclExistsSql,
  readFileBytes,
  recordChange,
  syncPendingNodeEmbeddings,
} from "@syno/operations";
import { handleMcp, queryVisiblePresence } from "./mcp.js";
import { createWorker } from "./worker.js";
import { McpSessionHub } from "./mcp-sessions.js";
import { allowedMcpResources, effectiveBaseUrl, registerOAuthRoutes } from "./oauth.js";
import { registerPasswordAuthRoutes } from "./password-auth.js";
import { registerPublicShareRoutes } from "./share.js";
import { registerPortabilityRoutes } from "./portability.js";
import { registerSystemOpsRoutes, registerStaticWebRoutes, registerAuditExportRoutes } from "./system-ops.js";
import { registerJarvisContractRoutes } from "./jarvis-adapter.js";
import { registerBookmarkMetaRoutes } from "./bookmark-meta.js";
import { createCollab } from "./collab.js";
import { AgentActivityTracker } from "./presence.js";
import { getSchema } from "@syno/editor";
import type { Config } from "./config.js";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
const COMPRESS_MIN_BYTES = 1024;
const HEALTH_MIG_CACHE_TTL_MS = 15_000;

function isCompressibleContentType(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const ct = raw.split(";")[0]!.trim().toLowerCase();
  if (!ct || ct === "text/event-stream") return false;
  if (ct.startsWith("text/")) return true;
  return (
    ct === "application/json" ||
    ct.endsWith("+json") ||
    ct === "application/javascript" ||
    ct === "application/ecmascript" ||
    ct === "application/xml" ||
    ct.endsWith("+xml")
  );
}

function acceptsEncoding(acceptEncoding: string, target: "br" | "gzip"): boolean {
  for (const rawPart of acceptEncoding.split(",")) {
    const part = rawPart.trim().toLowerCase();
    if (!part) continue;
    const [enc, ...params] = part.split(";").map((s) => s.trim());
    if (enc !== target) continue;
    let q = 1;
    for (const p of params) {
      if (p.startsWith("q=")) {
        const parsed = Number(p.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    return q > 0;
  }
  return false;
}

function appendVaryAcceptEncoding(reply: import("fastify").FastifyReply): void {
  const existing = reply.getHeader("vary");
  if (!existing) {
    reply.header("vary", "Accept-Encoding");
    return;
  }
  const text = Array.isArray(existing) ? existing.join(", ") : String(existing);
  const parts = text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === "accept-encoding")) {
    parts.push("Accept-Encoding");
    reply.header("vary", parts.join(", "));
  }
}

const SAFE_INLINE_MIME_EXACT = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
]);

function isSafeInlineMime(mime: string): boolean {
  const base = mime.split(";")[0]!.trim().toLowerCase();
  if (SAFE_INLINE_MIME_EXACT.has(base)) return true;
  return base.startsWith("audio/") || base.startsWith("video/");
}

function extractClientMeta(req: {
  ip?: string;
  headers: {
    "user-agent"?: string | string[];
    "x-forwarded-for"?: string | string[];
  };
}): ClientMeta {
  const rawUa = req.headers["user-agent"];
  const userAgent = Array.isArray(rawUa) ? (rawUa[0] ?? null) : (rawUa ?? null);
  const rawFwd = req.headers["x-forwarded-for"];
  const fwdStr = Array.isArray(rawFwd) ? rawFwd[0] : rawFwd;
  const fwdIp =
    typeof fwdStr === "string" && fwdStr.trim() ? fwdStr.split(",")[0]!.trim() : null;
  return {
    ip: fwdIp || req.ip || null,
    userAgent,
  };
}

const MUTATING_EMBED_OPS = new Set([
  "node.create",
  "node.duplicate",
  "node.setBlocks",
  "node.patchBlocks",
  "node.updateTitle",
  "node.updateProps",
  "node.move",
  "node.delete",
  "node.restore",
  "node.restoreRevision",
  "record.create",
  "record.update",
  "record.delete",
  "record.restore",
  "proposal.approve",
  "blockAcl.upsert",
  "blockAcl.remove",
  "change.undo",
  "session.undo",
]);

export function buildServer(
  cfg: Config,
  pool: Pool,
  registry: OperationRegistry,
  opts?: { embeddingProvider?: EmbeddingProviderLike | null },
) {
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });

  // 零依赖 HTTP 响应压缩（node:zlib）：仅压缩 >= 1024B 的文本/JSON 响应，严格跳过 SSE、ZIP 与二进制内容
  app.addHook("onSend", async (req, reply, payload) => {
    if (payload === null || payload === undefined) return payload;
    if (req.method === "HEAD") return payload;
    if (reply.statusCode < 200 || reply.statusCode === 204 || reply.statusCode === 304) return payload;
    if (reply.getHeader("content-encoding")) return payload;
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;

    const contentType = reply.getHeader("content-type");
    if (!isCompressibleContentType(contentType)) return payload;

    const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
    if (buf.byteLength < COMPRESS_MIN_BYTES) return payload;

    appendVaryAcceptEncoding(reply);

    const rawAe = req.headers["accept-encoding"];
    const ae = Array.isArray(rawAe) ? rawAe.join(",") : (rawAe ?? "");
    if (!ae) return payload;

    let encoding: "br" | "gzip" | null = null;
    if (acceptsEncoding(ae, "br")) {
      encoding = "br";
    } else if (acceptsEncoding(ae, "gzip")) {
      encoding = "gzip";
    }
    if (!encoding) return payload;

    const compressed =
      encoding === "br"
        ? await brotliAsync(buf, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          })
        : await gzipAsync(buf, { level: 5 });

    if (compressed.byteLength >= buf.byteLength) return payload;

    reply.header("content-encoding", encoding);
    reply.header("content-length", compressed.byteLength);
    return compressed;
  });

  const embeddingProvider =
    opts?.embeddingProvider !== undefined
      ? opts.embeddingProvider
      : cfg.embedding
        ? createEmbeddingProvider(cfg.embedding)
        : null;
  const mcpHub = new McpSessionHub();

  const disableInProcessWorker = process.env.SYNO_DISABLE_INPROCESS_WORKER === "true";

  let embedSyncBusy = false;
  const triggerEmbeddingSync = () => {
    if (disableInProcessWorker || !embeddingProvider || embedSyncBusy) return;
    embedSyncBusy = true;
    void syncPendingNodeEmbeddings(pool, embeddingProvider, { limit: 24 })
      .catch(() => {})
      .finally(() => {
        embedSyncBusy = false;
      });
  };
  const embedIntervalMs = Math.max(1000, cfg.embedding?.syncIntervalMs ?? 5000);
  const embedTimer =
    !disableInProcessWorker && embeddingProvider
      ? setInterval(triggerEmbeddingSync, embedIntervalMs)
      : null;
  embedTimer?.unref();

  const notifyMcpMutation = (
    workspaceId: string,
    opName: string,
    rawInput: unknown,
    rawResult: unknown,
  ) => {
    if (MUTATING_EMBED_OPS.has(opName)) {
      setImmediate(triggerEmbeddingSync);
    }
    const input =
      rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};
    const result =
      rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
        ? (rawResult as Record<string, unknown>)
        : {};
    const resultNode =
      result.node && typeof result.node === "object" ? (result.node as Record<string, unknown>) : {};
    const resultCollection =
      result.collection && typeof result.collection === "object"
        ? (result.collection as Record<string, unknown>)
        : {};
    const resultRecord =
      result.record && typeof result.record === "object" ? (result.record as Record<string, unknown>) : {};

    const nodeIds = new Set<string>();
    for (const candidate of [
      input.nodeId,
      result.nodeId,
      resultNode.id,
      input.collectionId,
      result.collectionId,
      resultCollection.id,
      resultRecord.collection_id,
      resultRecord.node_id,
    ]) {
      if (typeof candidate === "string" && candidate) {
        nodeIds.add(candidate);
      }
    }
    if (Array.isArray(result.nodeIds)) {
      for (const id of result.nodeIds) {
        if (typeof id === "string" && id) nodeIds.add(id);
      }
    }
    if (Array.isArray(result.revertedNodeIds)) {
      for (const id of result.revertedNodeIds) {
        if (typeof id === "string" && id) nodeIds.add(id);
      }
    }
    if (nodeIds.size === 0) return;

    const treeChanged =
      opName === "node.create" ||
      opName === "node.duplicate" ||
      opName === "node.updateTitle" ||
      opName === "node.move" ||
      opName === "node.delete" ||
      opName === "node.restore" ||
      opName === "collection.create" ||
      opName === "change.undo";
    const schemaChanged = opName.startsWith("collection.");

    for (const nodeId of nodeIds) {
      void mcpHub
        .notifyNodeUpdated(pool, workspaceId, nodeId, { treeChanged, schemaChanged })
        .catch(() => {});
    }
  };

  // 协作层与 HTTP 共用同一个端口：Fastify 负责 http，Hocuspocus 挂 upgrade
  const collab = createCollab(cfg, {
    pool,
    registry,
    schema: getSchema(),
    onDocPersisted: (workspaceId, nodeId) => {
      setImmediate(triggerEmbeddingSync);
      void mcpHub.notifyNodeUpdated(pool, workspaceId, nodeId).catch(() => {});
    },
  });
  const presence = new AgentActivityTracker(
    (nodeId, entry) => {
      collab.broadcastNodeStateless(nodeId, { type: "agent-presence", entry });
    },
    (nodeId, principalId) => {
      collab.broadcastNodeStateless(nodeId, { type: "agent-presence-cleared", principalId });
    },
  );
  const worker = disableInProcessWorker ? null : createWorker(pool, {
    registry,
    sweepIntervalMs: Number(process.env.SYNO_SWEEP_INTERVAL_MS ?? 10 * 60 * 1000),
    onError: (task, error) => app.log.error({ task, err: error }, "background worker failed"),
  });
  const triggerOutboxFlush = () => { void worker?.runOutboxOnce(); };
  worker?.start();

  app.addHook("onReady", async () => collab.attach(app.server));
  app.addHook("onClose", async () => {
    await worker?.stop();
    if (embedTimer) clearInterval(embedTimer);
    mcpHub.closeAll();
    await collab.close();
  });

  const resolve = (
    h: string | undefined,
    expectedResource?: string | string[],
    cookieHeader?: string | undefined,
    clientMeta?: ClientMeta,
  ) => resolveBearer(pool, h, expectedResource, cookieHeader, clientMeta);

  const resolveReq = (req: {
    ip?: string;
    headers: {
      authorization?: string;
      cookie?: string;
      "user-agent"?: string | string[];
      "x-forwarded-for"?: string | string[];
    };
  }, expectedResource?: string | string[]) => resolve(req.headers.authorization, expectedResource, req.headers.cookie, extractClientMeta(req));

  // CSRF 防护：对仅凭 HttpOnly Cookie 认证的写请求校验 Origin / Referer 同源与 Sec-Fetch-Site
  app.addHook("preHandler", async (req, reply) => {
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
    const path = req.url.split("?")[0] ?? "";
    if (path.startsWith("/api/jarvis/v1/")) return;
    if (!path.startsWith("/api/") && path !== "/oauth/authorize/decision") return;
    if (req.headers.authorization) return;
    if (!parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME)) return;

    const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
    if (secFetchSite === "cross-site") {
      return reply.code(403).send({ error: { code: "forbidden", message: "跨站请求来源校验失败（CSRF）" } });
    }
    const rawOrigin =
      (typeof req.headers.origin === "string" && req.headers.origin) ||
      (typeof req.headers.referer === "string" && req.headers.referer) ||
      "";
    if (rawOrigin) {
      let originHost = "";
      try {
        originHost = new URL(rawOrigin).host.toLowerCase();
      } catch {
        return reply.code(403).send({ error: { code: "forbidden", message: "跨站请求来源校验失败（CSRF）" } });
      }
      const allowedHosts = new Set<string>();
      const fwdHost = req.headers["x-forwarded-host"];
      if (typeof fwdHost === "string" && fwdHost.trim()) {
        allowedHosts.add(fwdHost.split(",")[0]!.trim().toLowerCase());
      }
      if (typeof req.headers.host === "string" && req.headers.host.trim()) {
        allowedHosts.add(req.headers.host.trim().toLowerCase());
      }
      try {
        allowedHosts.add(new URL(cfg.publicBaseUrl).host.toLowerCase());
      } catch {
        /* ignore */
      }
      if (!allowedHosts.has(originHost)) {
        return reply.code(403).send({ error: { code: "forbidden", message: "跨站请求来源校验失败（CSRF）" } });
      }
    }
  });

  registerPasswordAuthRoutes(app, pool, resolveReq);
  registerOAuthRoutes(app, cfg, pool, registry, resolve);
  registerPublicShareRoutes(app, cfg, pool);
  registerPortabilityRoutes(app, pool, registry, resolveReq, collab.syncExternalDoc);
  registerSystemOpsRoutes(app, pool, resolveReq);
  registerAuditExportRoutes(app, pool, resolveReq);
  registerBookmarkMetaRoutes(app, resolveReq);
  registerJarvisContractRoutes(app, cfg, pool, registry, resolveReq, {
    embeddingProvider,
    onExternalDocChange: collab.syncExternalDoc,
    onExternalMetaChange: (nodeId, editorId) => {
      collab.broadcastNodeStateless(nodeId, { type: "external-meta-updated", nodeId, editorId });
    },
    onExternalProposalChange: (nodeId) => {
      collab.broadcastNodeStateless(nodeId, { type: "proposal-updated", nodeId });
    },
  });

  let healthMigCache: {
    status: Awaited<ReturnType<typeof getMigrationStatus>>;
    expiresAt: number;
  } | null = null;
  let healthMigInFlight: Promise<Awaited<ReturnType<typeof getMigrationStatus>>> | null = null;

  app.get("/health", async (_req, reply) => {
    try {
      const now = Date.now();
      let mig: Awaited<ReturnType<typeof getMigrationStatus>>;
      if (healthMigCache && now < healthMigCache.expiresAt) {
        // 命中 15s 缓存时仅执行轻量 select 1 探活，避免每次健康检查重读并 SHA-256 磁盘上全部迁移 SQL
        await pool.query("select 1");
        mig = healthMigCache.status;
      } else {
        if (!healthMigInFlight) {
          healthMigInFlight = getMigrationStatus(pool).finally(() => {
            healthMigInFlight = null;
          });
        }
        mig = await healthMigInFlight;
        healthMigCache = { status: mig, expiresAt: Date.now() + HEALTH_MIG_CACHE_TTL_MS };
      }
      return {
        ok: true,
        dbOk: true,
        version: mig.appVersion,
        schemaVersion: mig.currentVersion,
        pendingMigrations: mig.pending.length,
        compatibleWithApp: mig.compatibleWithApp,
        collab: cfg.collabPath,
        documents: collab.hocuspocus.getDocumentsCount(),
      };
    } catch {
      healthMigCache = null;
      return reply.code(503).send({
        ok: false,
        dbOk: false,
        version: "0.1.0",
        collab: cfg.collabPath,
      });
    }
  });

  app.get("/api/openapi.json", async (_req, reply) => {
    reply.header("content-type", "application/json");
    return registry.toOpenApi(cfg.publicBaseUrl);
  });

  app.get("/api/presence", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    const q = (req.query ?? {}) as { nodeId?: string };
    const visible = await queryVisiblePresence(pool, presence, auth.principal, q.nodeId ?? null);
    return reply.send({
      entries: visible.agents,
      agents: visible.agents,
      humans: visible.humans,
      all: visible.all,
    });
  });

  app.post("/api/presence/heartbeat", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    const body = (req.body ?? {}) as {
      nodeId?: string | null;
      activity?: "viewing" | "editing";
      summary?: string;
    };
    const activity: "viewing" | "editing" = body.activity === "editing" ? "editing" : "viewing";
    const nodeId =
      body.nodeId === null
        ? null
        : typeof body.nodeId === "string" && body.nodeId.trim()
          ? body.nodeId.trim()
          : undefined;

    if (typeof nodeId === "string") {
      await withReadClient(pool, auth.principal.workspace_id, (c) =>
        assertDelegatedAccess(c, auth.principal, auth.actByPrincipal, "viewer", { type: "node", id: nodeId }, pool),
      );
    }

    if (auth.principal.kind === "human") {
      const entry = presence.recordHumanHeartbeat(auth.principal, {
        nodeId,
        activity,
        summary: typeof body.summary === "string" ? body.summary : undefined,
      });
      return reply.send({ ok: true, entry });
    }
    if (auth.principal.kind === "agent") {
      const entry = presence.record(
        auth.principal,
        activity === "editing" ? "node.patchBlocks" : "node.get",
        nodeId ? { nodeId } : {},
      );
      return reply.send({ ok: true, entry });
    }
    return reply.send({ ok: true, entry: null });
  });

  // Phase 2 D11：短时效 Agent 令牌交换（Agent PAT 自换 或 人类会话/PAT 签发带 act_by 委托的 15min syno_oat_ 令牌）
  app.post("/api/auth/agent-token", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });

    const body = (req.body ?? {}) as {
      agentId?: string;
      ttlSeconds?: number;
      resource?: string;
      scope?: string;
      actByPrincipalId?: string | null;
    };

    const rawTtl = body.ttlSeconds === undefined ? 900 : Number(body.ttlSeconds);
    if (!Number.isFinite(rawTtl) || rawTtl < 60 || rawTtl > 3600) {
      return reply.code(400).send({
        error: { code: "bad_request", message: "ttlSeconds 必须在 60 到 3600 秒之间（默认 900）" },
      });
    }
    const ttlSeconds = Math.trunc(rawTtl);

    const base = effectiveBaseUrl(req, cfg);
    const rawResource = typeof body.resource === "string" && body.resource.trim()
      ? body.resource.trim().replace(/\/+$/, "")
      : `${base}/mcp`;
    if (rawResource.length > 512 || !/^https?:\/\/[^/\s]+/i.test(rawResource)) {
      return reply.code(400).send({
        error: { code: "bad_request", message: "resource 必须是合法的 http(s) URL" },
      });
    }

    let targetAgentId = "";
    let effectiveActById: string | null = null;
    let authorizedBy = auth.principal.id;

    if (auth.principal.kind === "agent") {
      if (auth.authKind !== "pat") {
        return reply.code(403).send({
          error: { code: "forbidden", message: "仅允许使用 Agent PAT 换取短时效令牌" },
        });
      }
      if (body.agentId && body.agentId !== auth.principal.id) {
        return reply.code(403).send({
          error: { code: "forbidden", message: "Agent 只能为自身换取短时效令牌" },
        });
      }
      if (
        body.actByPrincipalId !== undefined &&
        body.actByPrincipalId !== null &&
        body.actByPrincipalId !== ""
      ) {
        return reply.code(403).send({
          error: { code: "forbidden", message: "Agent 不得自签人类委托（act_by）令牌" },
        });
      }
      targetAgentId = auth.principal.id;
      effectiveActById = null;
      authorizedBy = auth.principal.owner_id ?? auth.principal.id;
    } else if (auth.principal.kind === "human") {
      targetAgentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
      if (!targetAgentId) {
        return reply.code(400).send({ error: { code: "bad_request", message: "agentId 必填" } });
      }
      const agentRes = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string; owner_id: string | null; status: string }>(
        "select id, owner_id, status from principals where id = $1 and workspace_id = $2 and kind = 'agent' limit 1",
        [targetAgentId, auth.principal.workspace_id],
      ));
      const agentRow = agentRes.rows[0];
      if (!agentRow) {
        return reply.code(404).send({ error: { code: "not_found", message: "Agent 不存在" } });
      }
      if (agentRow.status !== "active") {
        return reply.code(403).send({ error: { code: "forbidden", message: "目标 Agent 已被停用或吊销" } });
      }

      const wsOwnerRes = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
            and (expires_at is null or expires_at > now())
          limit 1`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      ));
      const isWsOwner = Boolean(wsOwnerRes.rows[0]);
      const isAgentOwner = agentRow.owner_id === auth.principal.id;

      if (body.actByPrincipalId === null) {
        if (!isAgentOwner && !isWsOwner) {
          return reply.code(403).send({
            error: { code: "forbidden", message: "仅 Agent 归属人或工作空间管理员可签发非委托 Agent 令牌" },
          });
        }
        effectiveActById = null;
      } else if (typeof body.actByPrincipalId === "string" && body.actByPrincipalId.trim()) {
        const requestedActBy = body.actByPrincipalId.trim();
        if (requestedActBy !== auth.principal.id) {
          if (!isWsOwner) {
            return reply.code(403).send({
              error: { code: "forbidden", message: "只能以自身身份作为 act_by 委托人" },
            });
          }
          const actHumanRes = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string }>(
            "select id from principals where id = $1 and workspace_id = $2 and kind = 'human' and status = 'active' limit 1",
            [requestedActBy, auth.principal.workspace_id],
          ));
          if (!actHumanRes.rows[0]) {
            return reply.code(404).send({ error: { code: "not_found", message: "指定的 act_by 人类主体不存在或已停用" } });
          }
        }
        effectiveActById = requestedActBy;
      } else {
        effectiveActById = auth.principal.id;
      }

      if (!isAgentOwner && !isWsOwner) {
        await withReadClient(pool, auth.principal.workspace_id, (c) =>
          assertAccess(c, auth.principal, "viewer", {
            type: "workspace",
            id: auth.principal.workspace_id,
            anyScope: true,
          }),
        );
      }
      authorizedBy = auth.principal.id;
    } else {
      return reply.code(403).send({ error: { code: "forbidden", message: "不支持的主体类型" } });
    }

    const rawScopeTokens = (
      typeof body.scope === "string" && body.scope.trim()
        ? body.scope.trim()
        : "mcp:tools mcp:resources mcp:prompts"
    )
      .split(/\s+/)
      .filter((s) => s.length > 0 && !s.startsWith(ACT_SCOPE_PREFIX));
    if (effectiveActById) {
      rawScopeTokens.push(`${ACT_SCOPE_PREFIX}${effectiveActById}`);
    }
    const finalScope = rawScopeTokens.join(" ");

    const { token, hash } = mintToken(OAUTH_ACCESS_PREFIX);
    const credId = ulid();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    const clientMeta = extractClientMeta(req);

    await withWorkspaceClient(pool, auth.principal.workspace_id, async (c) => {
      await c.query(
        `insert into oauth_clients
          (client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, registration_kind)
         values
          ('syno_agent_token_exchange', 'Syno Agent Short-Lived Token Exchange', '[]'::jsonb,
           '["urn:ietf:params:oauth:grant-type:token-exchange"]'::jsonb, '[]'::jsonb, 'none', 'static')
         on conflict (client_id) do nothing`,
      );
      await c.query(
        `insert into credentials (id, principal_id, kind, label, token_hash, expires_at)
         values ($1, $2, 'oauth', $3, $4, $5)`,
        [
          credId,
          targetAgentId,
          effectiveActById ? "agent-token-exchange (delegated)" : "agent-token-exchange",
          hash,
          expiresAt,
        ],
      );
      await c.query(
        `insert into oauth_tokens
          (credential_id, client_id, workspace_id, principal_id, authorized_by, resource, scope)
         values ($1, 'syno_agent_token_exchange', $2, $3, $4, $5, $6)`,
        [credId, auth.principal.workspace_id, targetAgentId, authorizedBy, rawResource, finalScope],
      );
      const auditCtx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId: null,
        pool,
        traceId: ulid(),
        audit: { audited: false },
        clientMeta,
      };
      await recordChange(c, auditCtx, {
        op: "credential.exchange",
        riskClass: 1,
        nodeId: null,
        payload: {
          credentialId: credId,
          agentId: targetAgentId,
          ttlSeconds,
          resource: rawResource,
          scope: finalScope,
          actByPrincipalId: effectiveActById,
        },
        inverse: null,
      });
    });

    return reply.send({
      access_token: token,
      token_type: "Bearer",
      expires_in: ttlSeconds,
      expires_at: expiresAt.toISOString(),
      credential_id: credId,
      agent_id: targetAgentId,
      resource: rawResource,
      scope: finalScope,
      act_by: effectiveActById,
    });
  });

  app.post("/api/ops/:name", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });

    const rawSessionHeader = req.headers["x-syno-session"];
    let sessionId: string | null = null;
    if (typeof rawSessionHeader === "string" && rawSessionHeader.trim()) {
      sessionId = rawSessionHeader.trim();
      const sRes = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ principal_id: string; status: string }>(
        "select principal_id, status from agent_sessions where id = $1 and workspace_id = $2",
        [sessionId, auth.principal.workspace_id],
      ));
      const sRow = sRes.rows[0];
      if (!sRow) {
        return reply.code(400).send({ error: { code: "bad_request", message: "无效的 x-syno-session：会话不存在" } });
      }
      if (sRow.principal_id !== auth.principal.id) {
        return reply.code(403).send({ error: { code: "forbidden", message: "禁止将变更归属到他人的 Agent 会话" } });
      }
      if (sRow.status !== "open") {
        return reply.code(400).send({ error: { code: "bad_request", message: "目标 Agent 会话已关闭或结束" } });
      }
    }

    const name = (req.params as { name: string }).name;
    const ctx: OpContext = {
      principal: auth.principal,
      credentialId: auth.credentialId,
      sessionId,
      pool,
      traceId: ulid(),
      audit: { audited: false },
      embeddingProvider,
      actByPrincipal: auth.actByPrincipal ?? null,
      clientMeta: extractClientMeta(req),
      onExternalDocChange: collab.syncExternalDoc,
      onExternalMetaChange: (nodeId, editorId) => {
        collab.broadcastNodeStateless(nodeId, { type: "external-meta-updated", nodeId, editorId });
      },
      onExternalProposalChange: (nodeId) => {
        collab.broadcastNodeStateless(nodeId, { type: "proposal-updated", nodeId });
      },
    };
    try {
      const result = await registry.execute(name, req.body, ctx);
      if (auth.principal.kind === "agent") {
        presence.record(auth.principal, name, req.body, { sessionId });
      } else if (auth.principal.kind === "human") {
        presence.recordHumanOp(auth.principal, name, req.body);
      }
      notifyMcpMutation(auth.principal.workspace_id, name, req.body, result);
      if (name === "session.fail") {
        const failed = result as { session?: { principalId?: string } };
        if (failed.session?.principalId) {
          presence.clear(auth.principal.workspace_id, failed.session.principalId);
        }
      } else if (name === "agent.update") {
        const updated = result as { agent?: { id?: string; status?: string } };
        if (updated.agent?.id) {
          invalidateAuthCache(updated.agent.id);
          if (updated.agent.status === "suspended") {
            presence.clear(auth.principal.workspace_id, updated.agent.id);
          }
        }
      } else if (name === "agent.resetTrust") {
        const targetAgentId = (req.body as { agentId?: string } | null)?.agentId;
        if (targetAgentId) invalidateAuthCache(targetAgentId);
      }
      // 仅写操作（baseRisk >= 1）会向 outbox_events 写入事件；只读操作绝不唤醒 Outbox 扫描风暴
      const executedOp = registry.get(name);
      if (executedOp.baseRisk >= 1 && !name.startsWith("webhook.") && !name.startsWith("automation.")) {
        setImmediate(triggerOutboxFlush);
      }
      if (!executedOp.readOnly) reply.header("x-syno-op-mutated", "1");
      return reply.send(result);
    } catch (e) {
      return sendError(reply, e);
    }
  });

  // 文件下载：支持 Bearer 与同站 HttpOnly Cookie，严格校验节点/工作空间 ACL 并强制安全响应头防存储型 XSS
  app.get("/api/files/:id", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    const fileId = (req.params as { id: string }).id;
    const { principal, actByPrincipal } = auth;
    const wsId = principal.workspace_id;
    const subjects = accessSubjects(principal, actByPrincipal);

    const file = await withReadClient(pool, wsId, async (c) => {
      const metaRes = await c.query<{ id: string; uploaded_by: string }>(
        "select id, uploaded_by from files where id = $1 and workspace_id = $2 and deleted_at is null",
        [fileId, wsId],
      );
      const meta = metaRes.rows[0];
      if (!meta) throw new AppError("not_found", "文件不存在");

      let allowed = subjects.length === 1 &&
        (meta.uploaded_by === principal.id || await hasWorkspaceRelation(c, principal, "owner"));
      if (!allowed) {
        const visible = subjects.map((_, index) => nodeViewerAclExistsSql(`$${index + 3}`, "n")).join(" and ");
        const refRes = await c.query<{ total_refs: number; visible_refs: number }>(
          `select count(*)::int as total_refs,
                  count(*) filter (where ${visible})::int as visible_refs
             from nodes n
            where n.workspace_id = $1
              and n.deleted_at is null
              and (position($2 in coalesce(n.doc::text, '')) > 0 or position($2 in coalesce(n.props::text, '')) > 0)`,
          [wsId, fileId, ...subjects],
        );
        const { total_refs, visible_refs } = refRes.rows[0]!;
        allowed = visible_refs > 0;
        if (total_refs === 0) {
          allowed = (meta.uploaded_by === principal.id || await hasWorkspaceRelation(c, principal, "viewer")) &&
            (!actByPrincipal || meta.uploaded_by === actByPrincipal.id || await hasWorkspaceRelation(c, actByPrincipal, "viewer"));
        }
      }
      if (!allowed) {
        throw new AppError("forbidden", "无权访问该文件");
      }

      return readFileBytes(fileId, wsId, (sql, params) => c.query(sql, params));
    });
    if (!file) throw new AppError("not_found", "文件不存在");
    const disposition = isSafeInlineMime(file.mime) ? "inline" : "attachment";
    return reply
      .header("content-type", file.mime)
      .header("content-disposition", `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("cache-control", "private, max-age=31536000, immutable")
      .send(file.data);
  });

  // credential.create：返回一次性明文 token，经事务落库并写入审计 hash 链
  app.post("/api/credentials", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有人类可以创建凭据" } });
    }
    const body = req.body as { agentId?: string; label?: string; expiresInHours?: number };
    const agentId = body.agentId;
    if (!agentId) {
      return reply.code(400).send({ error: { code: "bad_request", message: "agentId 必填" } });
    }
    const agentRow = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string; owner_id: string }>(
      "select id, owner_id from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [agentId, auth.principal.workspace_id],
    ));
    if (!agentRow.rows[0]) {
      return reply.code(404).send({ error: { code: "not_found", message: "Agent 不存在" } });
    }
    if (agentRow.rows[0].owner_id !== auth.principal.id) {
      const wsOwner = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
            and (expires_at is null or expires_at > now())`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      ));
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能创建凭据" } });
      }
    }
    const { token, hash } = mintToken();
    const credId = ulid();
    const label = body.label ?? "";
    const expiresAt = body.expiresInHours
      ? new Date(Date.now() + body.expiresInHours * 3600_000)
      : null;
    await withWorkspaceClient(pool, auth.principal.workspace_id, async (c) => {
      await c.query(
        `insert into credentials (id, principal_id, kind, label, token_hash, expires_at)
         values ($1, $2, 'pat', $3, $4, $5)`,
        [credId, agentId, label, hash, expiresAt],
      );
      const auditCtx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId: null,
        pool,
        traceId: ulid(),
        audit: { audited: false },
        clientMeta: extractClientMeta(req),
      };
      await recordChange(c, auditCtx, {
        op: "credential.create",
        riskClass: 2,
        nodeId: null,
        payload: {
          credentialId: credId,
          agentId,
          label,
          expiresAt: expiresAt?.toISOString() ?? null,
        },
        inverse: null,
      });
    });
    return reply.send({
      credentialId: credId,
      token,
      expiresAt: expiresAt?.toISOString() ?? null,
      warning: "此 token 仅显示一次，请立即保存",
    });
  });

  // credential.list：列出某个 Agent 的凭据（脱敏，不含 token_hash），仅限人类 owner / 工作空间 owner
  app.get("/api/credentials", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有人类可以查看 Agent 凭据列表" } });
    }
    const agentId = (req.query as { agentId?: string }).agentId;
    if (!agentId) return reply.code(400).send({ error: { code: "bad_request", message: "agentId 必填" } });
    const agentRow = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string; owner_id: string }>(
      "select id, owner_id from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [agentId, auth.principal.workspace_id],
    ));
    if (!agentRow.rows[0]) {
      return reply.code(404).send({ error: { code: "not_found", message: "Agent 不存在" } });
    }
    if (agentRow.rows[0].owner_id !== auth.principal.id) {
      const wsOwner = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
            and (expires_at is null or expires_at > now())`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      ));
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能查看凭据列表" } });
      }
    }
    const rows = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{
      id: string;
      kind: string;
      label: string;
      last_used_at: Date | null;
      last_used_ip: string | null;
      last_used_ua: string | null;
      inactivity_days: number | null;
      expires_at: Date | null;
      revoked_at: Date | null;
      created_at: Date;
      oauth_resource: string | null;
      oauth_scope: string | null;
      client_name: string | null;
    }>(
      `select cr.id, cr.kind, cr.label, cr.last_used_at, cr.last_used_ip, cr.last_used_ua, cr.inactivity_days,
              cr.expires_at, cr.revoked_at, cr.created_at,
              ot.resource as oauth_resource, ot.scope as oauth_scope, oc.client_name
         from credentials cr
         join principals p on p.id = cr.principal_id
         left join oauth_tokens ot on ot.credential_id = cr.id
         left join oauth_clients oc on oc.client_id = ot.client_id
        where cr.principal_id = $1 and p.workspace_id = $2
        order by cr.created_at desc`,
      [agentId, auth.principal.workspace_id],
    ));
    return reply.send({
      credentials: rows.rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        label: r.label,
        oauthResource: r.oauth_resource ?? null,
        oauthScope: r.oauth_scope ?? null,
        oauthClientName: r.client_name ?? null,
        lastUsedAt: r.last_used_at?.toISOString() ?? null,
        lastUsedIp: r.last_used_ip ?? null,
        lastUsedUa: r.last_used_ua ?? null,
        inactivityDays: r.inactivity_days ?? null,
        expiresAt: r.expires_at?.toISOString() ?? null,
        revokedAt: r.revoked_at?.toISOString() ?? null,
        createdAt: r.created_at.toISOString(),
        active: !r.revoked_at && (!r.expires_at || r.expires_at > new Date()),
      })),
    });
  });

  // credential.revoke：吊销凭据（若为 OAuth 2.1 令牌则连带吊销 refresh_token），写入审计 hash 链
  app.delete("/api/credentials/:id", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有人类可以吊销凭据" } });
    }
    const credId = (req.params as { id: string }).id;
    const credRow = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string; agent_id: string; owner_id: string }>(
      `select cr.id, p.id as agent_id, p.owner_id
         from credentials cr
         join principals p on p.id = cr.principal_id
        where cr.id = $1 and p.workspace_id = $2 and p.kind = 'agent'`,
      [credId, auth.principal.workspace_id],
    ));
    if (!credRow.rows[0]) {
      return reply.code(404).send({ error: { code: "not_found", message: "凭据不存在" } });
    }
    if (credRow.rows[0].owner_id !== auth.principal.id) {
      const wsOwner = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
            and (expires_at is null or expires_at > now())`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      ));
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能吊销凭据" } });
      }
    }
    const agentId = credRow.rows[0].agent_id;
    await withWorkspaceClient(pool, auth.principal.workspace_id, async (c) => {
      await c.query("update credentials set revoked_at = now() where id = $1", [credId]);
      await c.query("update oauth_tokens set revoked_at = now() where credential_id = $1", [credId]);
      const auditCtx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId: null,
        pool,
        traceId: ulid(),
        audit: { audited: false },
        clientMeta: extractClientMeta(req),
      };
      await recordChange(c, auditCtx, {
        op: "credential.revoke",
        riskClass: 2,
        nodeId: null,
        payload: { credentialId: credId, agentId },
        inverse: null,
      });
    });
    invalidateAuthCache(credId);
    invalidateAuthCache(agentId);
    return reply.send({ ok: true, credentialId: credId });
  });

  app.post("/mcp", async (req, reply) => {
    const base = effectiveBaseUrl(req, cfg);
    const expectedResources = allowedMcpResources(req, cfg);
    const rawSid = req.headers["mcp-session-id"];
    const incomingSessionId = typeof rawSid === "string" && rawSid.trim() ? rawSid.trim() : null;
    const acceptHeader = typeof req.headers.accept === "string" ? req.headers.accept : "";
    const singleBody =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as { method?: unknown; params?: { _meta?: { progressToken?: unknown } } })
        : null;
    const hasProgressToken =
      singleBody?.params?._meta?.progressToken !== undefined &&
      singleBody?.params?._meta?.progressToken !== null;
    const wantsInlineSse = Boolean(
      acceptHeader.includes("text/event-stream") &&
        singleBody?.method === "tools/call" &&
        hasProgressToken,
    );

    const clientMeta = extractClientMeta(req);
    const preAuth = wantsInlineSse
      ? await resolve(req.headers.authorization, expectedResources, undefined, clientMeta)
      : null;
    const streamInlineSse = wantsInlineSse && preAuth !== null;

    let finished = false;
    const reqAc = new AbortController();
    const onReplyClose = () => {
      if (!finished) {
        reqAc.abort(new AppError("cancelled", "客户端已断开连接"));
      }
    };
    reply.raw.once("close", onReplyClose);

    let sseRes: ServerResponse | null = null;
    let nextInlineEventId = 1;
    if (streamInlineSse) {
      reply.hijack();
      sseRes = reply.raw;
      const headers: Record<string, string> = {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      };
      if (incomingSessionId) {
        headers["mcp-session-id"] = incomingSessionId;
      }
      sseRes.writeHead(200, headers);
      sseRes.flushHeaders?.();
    }

    let shouldFlushOutbox = false;
    try {
      const out = await handleMcp(req.body, req.headers.authorization, {
        registry,
        pool,
        mcpResource: cfg.mcpResource,
        publicBaseUrl: base,
        sessionId: incomingSessionId,
        sessions: mcpHub,
        embeddingProvider,
        requestSignal: reqAc.signal,
        clientMeta,
        resolve: (h) =>
          preAuth ? Promise.resolve(preAuth) : resolve(h, expectedResources, undefined, clientMeta),
        onExternalDocChange: collab.syncExternalDoc,
        onExternalMetaChange: (nodeId, editorId) => {
          collab.broadcastNodeStateless(nodeId, { type: "external-meta-updated", nodeId, editorId });
        },
        onExternalProposalChange: (nodeId) => {
          collab.broadcastNodeStateless(nodeId, { type: "proposal-updated", nodeId });
        },
        onToolSuccess: (workspaceId, opName, args, result) => {
          notifyMcpMutation(workspaceId, opName, args, result);
          if (opName === "agent.update" || opName === "agent.resetTrust") {
            const targetAgentId = typeof args.agentId === "string" ? args.agentId : undefined;
            if (targetAgentId) invalidateAuthCache(targetAgentId);
          }
          try {
            const op = registry.get(opName);
            if (op.baseRisk >= 1 && !opName.startsWith("webhook.") && !opName.startsWith("automation.")) {
              shouldFlushOutbox = true;
            }
          } catch {
            /* ignore */
          }
        },
        onProgress: sseRes
          ? (notification) => {
              if (!sseRes || sseRes.writableEnded || sseRes.destroyed) return;
              try {
                sseRes.write(
                  `id: ${nextInlineEventId++}\nevent: message\ndata: ${JSON.stringify(notification)}\n\n`,
                );
              } catch {
                /* ignore */
              }
            }
          : undefined,
        presence,
      });
      if (shouldFlushOutbox) {
        setImmediate(triggerOutboxFlush);
      }

      if (sseRes) {
        if (!sseRes.writableEnded && !sseRes.destroyed) {
          if (out.body !== null) {
            sseRes.write(
              `id: ${nextInlineEventId++}\nevent: message\ndata: ${JSON.stringify(out.body)}\n\n`,
            );
          }
          sseRes.end();
        }
        return;
      }

      if (out.sessionId) {
        reply.header("mcp-session-id", out.sessionId);
      }
      if (out.wwwAuthenticate) {
        reply.header("www-authenticate", out.wwwAuthenticate);
      }
      if (out.body === null) return reply.code(out.status).send();
      return reply.code(out.status).header("content-type", "application/json").send(out.body);
    } catch (err) {
      if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
        sseRes.end();
        return;
      }
      throw err;
    } finally {
      finished = true;
      reply.raw.off("close", onReplyClose);
    }
  });

  // 本地演练回环接收端：fail-closed，仅当显式设置 SYNO_ALLOW_LOCAL_WEBHOOKS=true 时开放
  app.post("/api/webhooks/loopback/:channel", async (req, reply) => {
    if (process.env.SYNO_ALLOW_LOCAL_WEBHOOKS !== "true") {
      return reply.code(403).send({ error: { code: "forbidden", message: "已禁用本地演练回环端点" } });
    }
    const channel = (req.params as { channel: string }).channel;
    return reply.send({
      ok: true,
      channel,
      receivedEvent: req.headers["x-syno-event"] ?? null,
      deliveryId: req.headers["x-syno-delivery"] ?? null,
      signaturePresent: Boolean(req.headers["x-syno-signature"]),
      receivedAt: new Date().toISOString(),
    });
  });

  app.get("/mcp", async (req, reply) => {
    const accept = typeof req.headers.accept === "string" ? req.headers.accept : "";
    if (!accept.includes("text/event-stream")) {
      return reply.code(405).send({
        error: { code: "bad_request", message: "GET /mcp 仅支持 text/event-stream 事件流" },
      });
    }
    const base = effectiveBaseUrl(req, cfg);
    const expectedResources = allowedMcpResources(req, cfg);
    const auth = await resolve(
      req.headers.authorization,
      expectedResources,
      undefined,
      extractClientMeta(req),
    );
    if (!auth) {
      reply.header(
        "www-authenticate",
        `Bearer realm="syno", resource_metadata="${base.replace(/\/$/, "")}/.well-known/oauth-protected-resource"`,
      );
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }
    if (auth.authKind === "oauth") {
      const scopes = new Set((auth.scope ?? "").split(/\s+/).filter(Boolean));
      if (!scopes.has("mcp:resources")) {
        return reply.code(403).send({
          error: { code: "forbidden", message: "OAuth 令牌缺少所需权限范围（scope）：mcp:resources" },
        });
      }
    }
    const rawSid = req.headers["mcp-session-id"];
    const sessionId = typeof rawSid === "string" && rawSid.trim() ? rawSid.trim() : null;
    if (!sessionId) {
      return reply.code(400).send({ error: { code: "bad_request", message: "缺少 Mcp-Session-Id 请求头" } });
    }
    mcpHub.getSessionForOwner(sessionId, auth.principal.id);
    const rawLastId = req.headers["last-event-id"];
    const lastEventId = typeof rawLastId === "string" && rawLastId.trim() ? rawLastId.trim() : null;
    reply.hijack();
    mcpHub.attachStream(sessionId, auth.principal.id, reply.raw, lastEventId);
    return;
  });

  app.delete("/mcp", async (req, reply) => {
    const base = effectiveBaseUrl(req, cfg);
    const expectedResources = allowedMcpResources(req, cfg);
    const auth = await resolve(
      req.headers.authorization,
      expectedResources,
      undefined,
      extractClientMeta(req),
    );
    if (!auth) {
      reply.header(
        "www-authenticate",
        `Bearer realm="syno", resource_metadata="${base.replace(/\/$/, "")}/.well-known/oauth-protected-resource"`,
      );
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }
    const rawSid = req.headers["mcp-session-id"];
    const sessionId = typeof rawSid === "string" && rawSid.trim() ? rawSid.trim() : null;
    if (!sessionId) {
      return reply.code(400).send({ error: { code: "bad_request", message: "缺少 Mcp-Session-Id 请求头" } });
    }
    const deleted = mcpHub.deleteSession(sessionId, auth.principal.id);
    if (!deleted) {
      return reply.code(404).send({ error: { code: "not_found", message: "MCP 会话不存在或已关闭" } });
    }
    return reply.code(204).send();
  });

  registerStaticWebRoutes(app);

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
