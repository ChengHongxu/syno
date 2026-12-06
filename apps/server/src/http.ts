import Fastify from "fastify";
import type { ServerResponse } from "node:http";
import { ulid, AppError } from "@syno/shared";
import type { Pool } from "pg";
import { tx } from "@syno/db";
import type { EmbeddingProviderLike, OperationRegistry, OpContext } from "@syno/operations";
import { parseCookieValue, resolveBearer, SESSION_COOKIE_NAME } from "./auth.js";
import {
  createEmbeddingProvider,
  nodeViewerAclExistsSql,
  processOutboxBatch,
  readFileBytes,
  recordChange,
  subjectOf,
  sweepExpiredNodes,
  syncPendingNodeEmbeddings,
} from "@syno/operations";
import { handleMcp } from "./mcp.js";
import { McpSessionHub } from "./mcp-sessions.js";
import { allowedMcpResources, effectiveBaseUrl, registerOAuthRoutes } from "./oauth.js";
import { registerPasswordAuthRoutes } from "./password-auth.js";
import { registerPublicShareRoutes } from "./share.js";
import { registerPortabilityRoutes } from "./portability.js";
import { registerSystemOpsRoutes, registerStaticWebRoutes, registerAuditExportRoutes } from "./system-ops.js";
import { registerBookmarkMetaRoutes } from "./bookmark-meta.js";
import { getMigrationStatus } from "@syno/db";
import { createCollab } from "./collab.js";
import { AgentActivityTracker } from "./presence.js";
import { getSchema } from "@syno/editor";
import type { Config } from "./config.js";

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

  const embeddingProvider =
    opts?.embeddingProvider !== undefined
      ? opts.embeddingProvider
      : cfg.embedding
        ? createEmbeddingProvider(cfg.embedding)
        : null;
  const mcpHub = new McpSessionHub();

  let embedSyncBusy = false;
  const triggerEmbeddingSync = () => {
    if (!embeddingProvider || embedSyncBusy) return;
    embedSyncBusy = true;
    void syncPendingNodeEmbeddings(pool, embeddingProvider, { limit: 24 })
      .catch(() => {})
      .finally(() => {
        embedSyncBusy = false;
      });
  };
  const embedIntervalMs = Math.max(1000, cfg.embedding?.syncIntervalMs ?? 5000);
  const embedTimer = embeddingProvider ? setInterval(triggerEmbeddingSync, embedIntervalMs) : null;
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
  let outboxBusy = false;
  const triggerOutboxFlush = () => {
    if (outboxBusy) return;
    outboxBusy = true;
    void processOutboxBatch(pool, 50)
      .catch(() => {})
      .finally(() => {
        outboxBusy = false;
      });
  };
  const outboxTimer = setInterval(triggerOutboxFlush, 2000);
  outboxTimer.unref();

  // M6-2：定时巡检过期知识，间隔由 SYNO_SWEEP_INTERVAL_MS 控制（默认 10 分钟）
  const sweepIntervalMs = Number(process.env.SYNO_SWEEP_INTERVAL_MS ?? 10 * 60 * 1000);
  const sweepTimer = setInterval(() => {
    void pool.query<{ workspace_id: string }>(
      "select distinct workspace_id from nodes where deleted_at is null and review_state = 'verified' and review_due_at is not null and review_due_at <= now()"
    ).then(async (res) => {
      for (const row of res.rows) {
        const c = await pool.connect();
        try {
          await sweepExpiredNodes(c, row.workspace_id);
        } finally {
          c.release();
        }
      }
    }).catch(() => {});
  }, sweepIntervalMs);
  sweepTimer.unref();

  app.addHook("onReady", async () => collab.attach(app.server));
  app.addHook("onClose", async () => {
    clearInterval(outboxTimer);
    clearInterval(sweepTimer);
    if (embedTimer) clearInterval(embedTimer);
    mcpHub.closeAll();
    await collab.close();
  });

  const resolve = (
    h: string | undefined,
    expectedResource?: string | string[],
    cookieHeader?: string | undefined,
  ) => resolveBearer(pool, h, expectedResource, cookieHeader);

  const resolveReq = (req: { headers: { authorization?: string; cookie?: string } }) =>
    resolve(req.headers.authorization, undefined, req.headers.cookie);

  // CSRF 防护：对仅凭 HttpOnly Cookie 认证的写请求校验 Origin / Referer 同源与 Sec-Fetch-Site
  app.addHook("preHandler", async (req, reply) => {
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
    const path = req.url.split("?")[0] ?? "";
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

  app.get("/health", async (_req, reply) => {
    try {
      const mig = await getMigrationStatus(pool);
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
    const entries = presence.listActive(auth.principal.workspace_id, q.nodeId ?? null);
    const nodeIds = [...new Set(entries.map((e) => e.nodeId).filter((x): x is string => Boolean(x)))];
    if (nodeIds.length === 0) {
      return reply.send({ entries });
    }
    const visRes = await pool.query<{ id: string }>(
      `select n.id from nodes n
        where n.workspace_id = $1
          and n.id = any($2::text[])
          and n.deleted_at is null
          and ${nodeViewerAclExistsSql("$3", "n")}`,
      [auth.principal.workspace_id, nodeIds, subjectOf(auth.principal.id)],
    );
    const visibleIds = new Set(visRes.rows.map((r) => r.id));
    return reply.send({
      entries: entries.filter((e) => !e.nodeId || visibleIds.has(e.nodeId)),
    });
  });

  app.post("/api/ops/:name", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });

    const rawSessionHeader = req.headers["x-syno-session"];
    let sessionId: string | null = null;
    if (typeof rawSessionHeader === "string" && rawSessionHeader.trim()) {
      sessionId = rawSessionHeader.trim();
      const sRes = await pool.query<{ principal_id: string; status: string }>(
        "select principal_id, status from agent_sessions where id = $1 and workspace_id = $2",
        [sessionId, auth.principal.workspace_id],
      );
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
      presence.record(auth.principal, name, req.body, { sessionId });
      notifyMcpMutation(auth.principal.workspace_id, name, req.body, result);
      if (name === "session.fail") {
        const failed = result as { session?: { principalId?: string } };
        if (failed.session?.principalId) {
          presence.clear(auth.principal.workspace_id, failed.session.principalId);
        }
      } else if (name === "agent.update") {
        const updated = result as { agent?: { id?: string; status?: string } };
        if (updated.agent?.id && updated.agent.status === "suspended") {
          presence.clear(auth.principal.workspace_id, updated.agent.id);
        }
      }
      if (!name.startsWith("webhook.")) {
        setImmediate(triggerOutboxFlush);
      }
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
    const wsId = auth.principal.workspace_id;
    const subject = subjectOf(auth.principal.id);

    const metaRes = await pool.query<{ id: string; uploaded_by: string }>(
      "select id, uploaded_by from files where id = $1 and workspace_id = $2 and deleted_at is null",
      [fileId, wsId],
    );
    const meta = metaRes.rows[0];
    if (!meta) return reply.code(404).send({ error: { code: "not_found", message: "文件不存在" } });

    let allowed = meta.uploaded_by === auth.principal.id;
    if (!allowed) {
      const wsGrant = await pool.query<{ relation: string }>(
        `select relation from grants
          where workspace_id = $1 and subject = $2 and object = $3
            and (expires_at is null or expires_at > now())`,
        [wsId, subject, `workspace:${wsId}`],
      );
      const isWsOwner = wsGrant.rows.some((r) => r.relation === "owner");
      const isWsViewer = wsGrant.rows.some((r) =>
        ["viewer", "commenter", "approver", "editor", "publisher", "owner"].includes(r.relation),
      );
      if (isWsOwner) {
        allowed = true;
      } else {
        const refRes = await pool.query<{ total_refs: number; visible_refs: number }>(
          `select count(*)::int as total_refs,
                  count(*) filter (where ${nodeViewerAclExistsSql("$3", "n")})::int as visible_refs
             from nodes n
            where n.workspace_id = $1
              and n.deleted_at is null
              and (position($2 in coalesce(n.doc::text, '')) > 0 or position($2 in coalesce(n.props::text, '')) > 0)`,
          [wsId, fileId, subject],
        );
        const totalRefs = refRes.rows[0]?.total_refs ?? 0;
        const visibleRefs = refRes.rows[0]?.visible_refs ?? 0;
        allowed = totalRefs > 0 ? visibleRefs > 0 : isWsViewer;
      }
    }
    if (!allowed) {
      return reply.code(403).send({ error: { code: "forbidden", message: "无权访问该文件" } });
    }

    const file = await readFileBytes(fileId, wsId, (sql, params) => pool.query(sql, params));
    if (!file) return reply.code(404).send({ error: { code: "not_found", message: "文件不存在" } });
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
    const agentRow = await pool.query<{ id: string; owner_id: string }>(
      "select id, owner_id from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [agentId, auth.principal.workspace_id],
    );
    if (!agentRow.rows[0]) {
      return reply.code(404).send({ error: { code: "not_found", message: "Agent 不存在" } });
    }
    if (agentRow.rows[0].owner_id !== auth.principal.id) {
      const wsOwner = await pool.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
            and (expires_at is null or expires_at > now())`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      );
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能创建凭据" } });
      }
    }
    const { mintToken } = await import("./auth.js");
    const { token, hash } = mintToken();
    const credId = ulid();
    const label = body.label ?? "";
    const expiresAt = body.expiresInHours
      ? new Date(Date.now() + body.expiresInHours * 3600_000)
      : null;
    await tx(pool, async (c) => {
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
    const agentRow = await pool.query<{ id: string; owner_id: string }>(
      "select id, owner_id from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [agentId, auth.principal.workspace_id],
    );
    if (!agentRow.rows[0]) {
      return reply.code(404).send({ error: { code: "not_found", message: "Agent 不存在" } });
    }
    if (agentRow.rows[0].owner_id !== auth.principal.id) {
      const wsOwner = await pool.query<{ id: string }>(
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
            and (expires_at is null or expires_at > now())`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      );
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能查看凭据列表" } });
      }
    }
    const rows = await pool.query<{
      id: string;
      kind: string;
      label: string;
      last_used_at: Date | null;
      expires_at: Date | null;
      revoked_at: Date | null;
      created_at: Date;
      oauth_resource: string | null;
      oauth_scope: string | null;
      client_name: string | null;
    }>(
      `select cr.id, cr.kind, cr.label, cr.last_used_at, cr.expires_at, cr.revoked_at, cr.created_at,
              ot.resource as oauth_resource, ot.scope as oauth_scope, oc.client_name
         from credentials cr
         join principals p on p.id = cr.principal_id
         left join oauth_tokens ot on ot.credential_id = cr.id
         left join oauth_clients oc on oc.client_id = ot.client_id
        where cr.principal_id = $1 and p.workspace_id = $2
        order by cr.created_at desc`,
      [agentId, auth.principal.workspace_id],
    );
    return reply.send({
      credentials: rows.rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        label: r.label,
        oauthResource: r.oauth_resource ?? null,
        oauthScope: r.oauth_scope ?? null,
        oauthClientName: r.client_name ?? null,
        lastUsedAt: r.last_used_at?.toISOString() ?? null,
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
    const credRow = await pool.query<{ id: string; agent_id: string; owner_id: string }>(
      `select cr.id, p.id as agent_id, p.owner_id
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
        `select id from grants where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
            and (expires_at is null or expires_at > now())`,
        [auth.principal.workspace_id, `principal:${auth.principal.id}`, `workspace:${auth.principal.workspace_id}`],
      );
      if (!wsOwner.rows[0]) {
        return reply.code(403).send({ error: { code: "forbidden", message: "只有 Agent 的 owner 才能吊销凭据" } });
      }
    }
    const agentId = credRow.rows[0].agent_id;
    await tx(pool, async (c) => {
      await c.query("update credentials set revoked_at = now() where id = $1", [credId]);
      await c.query("update oauth_tokens set revoked_at = now() where credential_id = $1", [credId]);
      const auditCtx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId: null,
        pool,
        traceId: ulid(),
        audit: { audited: false },
      };
      await recordChange(c, auditCtx, {
        op: "credential.revoke",
        riskClass: 2,
        nodeId: null,
        payload: { credentialId: credId, agentId },
        inverse: null,
      });
    });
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

    const preAuth = wantsInlineSse ? await resolve(req.headers.authorization, expectedResources) : null;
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
        resolve: (h) => (preAuth ? Promise.resolve(preAuth) : resolve(h, expectedResources)),
        onExternalDocChange: collab.syncExternalDoc,
        onExternalMetaChange: (nodeId, editorId) => {
          collab.broadcastNodeStateless(nodeId, { type: "external-meta-updated", nodeId, editorId });
        },
        onExternalProposalChange: (nodeId) => {
          collab.broadcastNodeStateless(nodeId, { type: "proposal-updated", nodeId });
        },
        onToolSuccess: (workspaceId, opName, args, result) => {
          notifyMcpMutation(workspaceId, opName, args, result);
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
      setImmediate(triggerOutboxFlush);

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
    const auth = await resolve(req.headers.authorization, expectedResources);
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
    const auth = await resolve(req.headers.authorization, expectedResources);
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
