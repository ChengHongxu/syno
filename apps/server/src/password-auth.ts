import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { tx, type PrincipalRow } from "@syno/db";
import { AppError, keyBetween, ulid } from "@syno/shared";
import { recordChange, type OpContext } from "@syno/operations";
import {
  SESSION_COOKIE_NAME,
  SESSION_PREFIX,
  formatSessionCookie,
  hashPassword,
  mintToken,
  parseCookieValue,
  verifyPassword,
  type AuthResult,
} from "./auth.js";

const SESSION_TTL_SECONDS = 7 * 24 * 3600; // 7 天

function isSecureReq(req: FastifyRequest): boolean {
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string") return proto.split(",")[0]!.trim() === "https";
  return req.protocol === "https";
}

export function registerPasswordAuthRoutes(
  app: FastifyInstance,
  pool: Pool,
  resolveReq: (req: FastifyRequest) => Promise<AuthResult | null>,
) {
  app.get("/api/auth/status", async (req, reply) => {
    const wsRes = await pool.query<{ id: string; name: string }>(
      "select id, name from workspaces order by created_at asc limit 1",
    );
    const humanCntRes = await pool.query<{ cnt: number }>(
      "select count(*)::int as cnt from principals where kind = 'human'",
    );
    const pwCntRes = await pool.query<{ cnt: number }>(
      `select count(*)::int as cnt
         from credentials cr
         join principals p on p.id = cr.principal_id
        where cr.kind = 'password' and cr.revoked_at is null and p.kind = 'human' and p.status = 'active'`,
    );
    const auth = await resolveReq(req);
    return reply.send({
      initialized: (humanCntRes.rows[0]?.cnt ?? 0) > 0,
      hasPasswordLogin: (pwCntRes.rows[0]?.cnt ?? 0) > 0,
      workspaceName: wsRes.rows[0]?.name ?? null,
      session: auth
        ? {
            id: auth.principal.id,
            handle: auth.principal.handle,
            displayName: auth.principal.display_name,
            email: auth.principal.email,
            authKind: auth.authKind,
          }
        : null,
    });
  });

  // 首次安装初始化：仅当数据库尚无任何人类主体时允许创建首个工作空间与管理员账号
  app.post("/api/auth/bootstrap", async (req, reply) => {
    const body = (req.body ?? {}) as {
      workspaceName?: string;
      displayName?: string;
      handle?: string;
      email?: string;
      password?: string;
    };
    const email = (body.email ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    const displayName = (body.displayName ?? "").trim() || "管理员";
    const workspaceName = (body.workspaceName ?? "").trim() || "我的同知空间";
    const rawHandle = (body.handle ?? email.split("@")[0] ?? "admin")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    const handle = rawHandle.length >= 2 ? rawHandle : "admin";

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return reply.code(400).send({ error: { code: "bad_request", message: "请输入有效的邮箱地址" } });
    }
    if (password.length < 8) {
      return reply.code(400).send({ error: { code: "bad_request", message: "密码长度至少需要 8 位" } });
    }

    const pwHash = await hashPassword(password);
    const ses = mintToken(SESSION_PREFIX);

    try {
      const created = await tx(pool, async (c) => {
        const existing = await c.query<{ cnt: number }>(
          "select count(*)::int as cnt from principals where kind = 'human'",
        );
        if ((existing.rows[0]?.cnt ?? 0) > 0) {
          throw new AppError("conflict", "工作空间已完成初始化，请直接登录");
        }

        const wsRes = await c.query<{ id: string }>(
          "select id from workspaces order by created_at asc limit 1",
        );
        let workspaceId = wsRes.rows[0]?.id;
        if (!workspaceId) {
          workspaceId = ulid();
          const slug = `ws-${workspaceId.slice(-6).toLowerCase()}`;
          await c.query("insert into workspaces (id, slug, name) values ($1, $2, $3)", [
            workspaceId,
            slug,
            workspaceName,
          ]);
        }

        const principalId = ulid();
        const pRes = await c.query<PrincipalRow>(
          `insert into principals (id, workspace_id, kind, handle, display_name, email, status)
           values ($1, $2, 'human', $3, $4, $5, 'active')
           returning *`,
          [principalId, workspaceId, handle, displayName, email],
        );
        const principal = pRes.rows[0]!;

        await c.query(
          `insert into grants (id, workspace_id, subject, relation, object, granted_by)
           values ($1, $2, $3, 'owner', $4, $5)
           on conflict (subject, relation, object) do nothing`,
          [ulid(), workspaceId, `principal:${principalId}`, `workspace:${workspaceId}`, principalId],
        );

        const credId = ulid();
        await c.query(
          `insert into credentials (id, principal_id, kind, label, token_hash)
           values ($1, $2, 'password', '邮箱密码凭据 (Argon2id)', $3)`,
          [credId, principalId, pwHash],
        );

        const sessionId = ulid();
        await c.query(
          `insert into human_sessions (id, credential_id, principal_id, session_token_hash, user_agent, ip_addr, expires_at)
           values ($1, $2, $3, $4, $5, $6, now() + ($7 || ' seconds')::interval)`,
          [
            sessionId,
            credId,
            principalId,
            ses.hash,
            req.headers["user-agent"] ?? null,
            req.ip ?? null,
            String(SESSION_TTL_SECONDS),
          ],
        );

        // 若尚无空间，创建默认「笔记」空间
        const spCnt = await c.query<{ cnt: number }>(
          "select count(*)::int as cnt from spaces where workspace_id = $1",
          [workspaceId],
        );
        if ((spCnt.rows[0]?.cnt ?? 0) === 0) {
          const spaceId = ulid();
          await c.query(
            `insert into spaces (id, workspace_id, name, sort_key, created_by)
             values ($1, $2, '笔记', $3, $4)`,
            [spaceId, workspaceId, keyBetween(null, null), principalId],
          );
        }

        const auditCtx: OpContext = {
          principal,
          credentialId: credId,
          sessionId: null,
          pool,
          traceId: ulid(),
          audit: { audited: false },
        };
        await recordChange(c, auditCtx, {
          op: "auth.bootstrap",
          riskClass: 2,
          nodeId: null,
          payload: { principalId, handle, email },
          inverse: null,
        });

        return { principal };
      });

      reply.header(
        "set-cookie",
        formatSessionCookie(ses.token, SESSION_TTL_SECONDS, isSecureReq(req)),
      );
      return reply.code(201).send({
        ok: true,
        sessionToken: ses.token,
        principal: {
          id: created.principal.id,
          handle: created.principal.handle,
          displayName: created.principal.display_name,
          email: created.principal.email,
        },
      });
    } catch (e) {
      if (e instanceof AppError) {
        return reply.code(e.httpStatus).send({ error: { code: e.code, message: e.message } });
      }
      throw e;
    }
  });

  // 邮箱 + 密码（Argon2id）登录
  app.post("/api/auth/login", async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string; password?: string };
    const email = (body.email ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    if (!email || !password) {
      return reply.code(400).send({ error: { code: "bad_request", message: "请填写邮箱与密码" } });
    }

    const res = await pool.query<PrincipalRow & { credential_id: string; pw_hash: string }>(
      `select p.*, cr.id as credential_id, cr.token_hash as pw_hash
         from principals p
         join credentials cr on cr.principal_id = p.id
        where lower(p.email) = $1
          and p.kind = 'human'
          and p.status = 'active'
          and cr.kind = 'password'
          and cr.revoked_at is null
        order by cr.created_at desc
        limit 1`,
      [email],
    );
    const row = res.rows[0];
    if (!row) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "邮箱或密码不正确" } });
    }

    const ok = await verifyPassword(password, row.pw_hash);
    if (!ok) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "邮箱或密码不正确" } });
    }

    const ses = mintToken(SESSION_PREFIX);
    await pool.query(
      `insert into human_sessions (id, credential_id, principal_id, session_token_hash, user_agent, ip_addr, expires_at)
       values ($1, $2, $3, $4, $5, $6, now() + ($7 || ' seconds')::interval)`,
      [
        ulid(),
        row.credential_id,
        row.id,
        ses.hash,
        req.headers["user-agent"] ?? null,
        req.ip ?? null,
        String(SESSION_TTL_SECONDS),
      ],
    );

    reply.header(
      "set-cookie",
      formatSessionCookie(ses.token, SESSION_TTL_SECONDS, isSecureReq(req)),
    );
    return reply.send({
      ok: true,
      sessionToken: ses.token,
      principal: {
        id: row.id,
        handle: row.handle,
        displayName: row.display_name,
        email: row.email,
      },
    });
  });

  // 当前登录的人类主体设置或修改自己的邮箱与密码（Argon2id）
  app.post("/api/auth/set-password", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "仅人类成员可设置登录密码" } });
    }
    const body = (req.body ?? {}) as { email?: string; password?: string };
    const email = (body.email ?? auth.principal.email ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return reply.code(400).send({ error: { code: "bad_request", message: "请输入有效的邮箱地址" } });
    }
    if (password.length < 8) {
      return reply.code(400).send({ error: { code: "bad_request", message: "密码长度至少需要 8 位" } });
    }

    const pwHash = await hashPassword(password);
    try {
      await tx(pool, async (c) => {
        const conflict = await c.query<{ id: string }>(
          `select id from principals
            where workspace_id = $1 and lower(email) = $2 and id <> $3`,
          [auth.principal.workspace_id, email, auth.principal.id],
        );
        if (conflict.rows[0]) {
          throw new AppError("conflict", "该邮箱已被工作空间内其他成员绑定");
        }

        await c.query("update principals set email = $2 where id = $1", [auth.principal.id, email]);
        await c.query(
          "update credentials set revoked_at = now() where principal_id = $1 and kind = 'password' and revoked_at is null",
          [auth.principal.id],
        );
        const credId = ulid();
        await c.query(
          `insert into credentials (id, principal_id, kind, label, token_hash)
           values ($1, $2, 'password', '邮箱密码凭据 (Argon2id)', $3)`,
          [credId, auth.principal.id, pwHash],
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
          op: "auth.setPassword",
          riskClass: 2,
          nodeId: null,
          payload: { principalId: auth.principal.id, email },
          inverse: null,
        });
      });

      return reply.send({ ok: true, email });
    } catch (e) {
      if (e instanceof AppError) {
        return reply.code(e.httpStatus).send({ error: { code: e.code, message: e.message } });
      }
      throw e;
    }
  });

  // 退出登录：吊销服务端会话并清除 HttpOnly Cookie
  app.post("/api/auth/logout", async (req, reply) => {
    const cookieToken = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    const bearer = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length).trim()
      : null;
    for (const tok of [cookieToken, bearer]) {
      if (tok && tok.startsWith(SESSION_PREFIX)) {
        const { sha256Hex } = await import("@syno/shared");
        await pool.query(
          "update human_sessions set revoked_at = now() where session_token_hash = $1 and revoked_at is null",
          [sha256Hex(tok)],
        );
      }
    }
    reply.header("set-cookie", formatSessionCookie("", 0, isSecureReq(req)));
    return reply.send({ ok: true });
  });
}
