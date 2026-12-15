import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { setWorkspaceContext, withReadClient, withSystemClient, withSystemRead, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { AppError, keyBetween, sha256Hex, ulid } from "@syno/shared";
import { hasWorkspaceRelation, recordChange, type OpContext } from "@syno/operations";
import {
  PAT_PREFIX,
  SESSION_COOKIE_NAME,
  SESSION_PREFIX,
  formatSessionCookie,
  hashPassword,
  invalidateAuthCache,
  mintToken,
  parseCookieValue,
  verifyPassword,
  type AuthResult,
} from "./auth.js";

const SESSION_TTL_SECONDS = 7 * 24 * 3600; // 7 天
const LOGIN_RATE_WINDOW_MS = 5 * 60_000;
const LOGIN_MAX_FAILURES = 10;

interface RateEntry {
  failures: number[];
}

function createFailureLimiter(windowMs: number, maxFailures: number) {
  const buckets = new Map<string, RateEntry>();
  const prune = (now: number) => {
    if (buckets.size <= 2000) return;
    for (const [k, v] of buckets) {
      const kept = v.failures.filter((t) => now - t < windowMs);
      if (kept.length === 0) buckets.delete(k);
      else v.failures = kept;
    }
  };
  return {
    isLimited(key: string): boolean {
      const now = Date.now();
      const entry = buckets.get(key);
      if (!entry) return false;
      entry.failures = entry.failures.filter((t) => now - t < windowMs);
      if (entry.failures.length === 0) {
        buckets.delete(key);
        return false;
      }
      return entry.failures.length >= maxFailures;
    },
    recordFailure(key: string): void {
      const now = Date.now();
      prune(now);
      const entry = buckets.get(key) ?? { failures: [] };
      entry.failures = entry.failures.filter((t) => now - t < windowMs);
      entry.failures.push(now);
      buckets.set(key, entry);
    },
    clear(key: string): void {
      buckets.delete(key);
    },
  };
}

function isSecureReq(req: FastifyRequest): boolean {
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string") return proto.split(",")[0]!.trim() === "https";
  return req.protocol === "https";
}

async function createSession(c: PoolClient, req: FastifyRequest, principalId: string, credentialId: string) {
  const session = mintToken(SESSION_PREFIX);
  // A session exchanged from a PAT may live only as long as the credential.
  const { rows } = await c.query<{ max_age: number }>(
    `with created as (
       insert into human_sessions (id, credential_id, principal_id, session_token_hash, user_agent, ip_addr, expires_at)
       select $1, cr.id, p.id, $4, $5, $6,
              least(cr.expires_at, now() + ($7 || ' seconds')::interval)
         from credentials cr join principals p on p.id = cr.principal_id
        where cr.id = $2 and p.id = $3 and p.kind = 'human' and p.status = 'active'
          and cr.revoked_at is null and (cr.expires_at is null or cr.expires_at > now())
       for share of p
       returning expires_at
     )
     select ceil(extract(epoch from expires_at - now()))::int as max_age from created`,
    [ulid(), credentialId, principalId, session.hash, req.headers["user-agent"] ?? null, req.ip ?? null, String(SESSION_TTL_SECONDS)],
  );
  return rows[0] ? { token: session.token, maxAge: rows[0].max_age } : null;
}

function issueSessionCookie(reply: FastifyReply, req: FastifyRequest, session: { token: string; maxAge: number }) {
  reply.header("set-cookie", formatSessionCookie(session.token, session.maxAge, isSecureReq(req)));
}

export function registerPasswordAuthRoutes(
  app: FastifyInstance,
  pool: Pool,
  resolveReq: (req: FastifyRequest) => Promise<AuthResult | null>,
) {
  const loginLimiter = createFailureLimiter(LOGIN_RATE_WINDOW_MS, LOGIN_MAX_FAILURES);
  app.get("/api/auth/status", async (req, reply) => {
    const status = await withSystemRead(pool, async (c) => (await c.query<{
      initialized: boolean; hasPasswordLogin: boolean;
    }>(
      `select exists (select 1 from principals where kind = 'human') as initialized,
              exists (select 1 from credentials cr join principals p on p.id = cr.principal_id
                       where cr.kind = 'password' and cr.revoked_at is null
                         and (cr.expires_at is null or cr.expires_at > now())
                         and p.kind = 'human' and p.status = 'active') as "hasPasswordLogin"`,
    )).rows[0]!);
    const auth = await resolveReq(req);
    const workspaceName = auth ? await withReadClient(pool, auth.principal.workspace_id, async (c) => {
      const res = await c.query<{ name: string }>("select name from workspaces where id = $1", [auth.principal.workspace_id]);
      return res.rows[0]?.name ?? null;
    }) : null;
    return reply.send({
      ...status,
      workspaceName,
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

    try {
      const created = await withSystemClient(pool, async (c) => {
        await c.query("select pg_advisory_xact_lock(hashtext('syno:auth.bootstrap'))");
        const existing = await c.query<{ cnt: number }>(
          "select count(*)::int as cnt from principals where kind = 'human'",
        );
        if ((existing.rows[0]?.cnt ?? 0) > 0) {
          throw new AppError("conflict", "工作空间已完成初始化，请直接登录");
        }

        const wsRes = await c.query<{ id: string }>(
          "select id from workspaces order by created_at asc limit 1",
        );
        const existingWorkspaceId = wsRes.rows[0]?.id;
        const workspaceId = existingWorkspaceId ?? ulid();
        await setWorkspaceContext(c, workspaceId);
        if (!existingWorkspaceId) {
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

        const session = await createSession(c, req, principalId, credId);
        if (!session) throw new AppError("unauthorized", "无法建立会话");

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

        return { principal, session };
      });

      issueSessionCookie(reply, req, created.session);
      return reply.code(201).send({
        ok: true,
        sessionToken: created.session.token,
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

    const rateKey = `${req.ip ?? "unknown"}:${email}`;
    if (loginLimiter.isLimited(rateKey)) {
      return reply
        .code(429)
        .header("retry-after", String(Math.ceil(LOGIN_RATE_WINDOW_MS / 1000)))
        .send({ error: { code: "rate_limited", message: "登录失败次数过多，请 5 分钟后再试" } });
    }

    const res = await withSystemRead(pool, (c) => c.query<PrincipalRow & { credential_id: string; pw_hash: string }>(
      `select p.*, cr.id as credential_id, cr.token_hash as pw_hash
         from principals p
         join credentials cr on cr.principal_id = p.id
        where lower(p.email) = $1
          and p.kind = 'human'
          and p.status = 'active'
          and cr.kind = 'password'
          and cr.revoked_at is null
          and (cr.expires_at is null or cr.expires_at > now())
        order by cr.created_at desc, cr.id desc`,
      [email],
    ));
    let row: (typeof res.rows)[number] | undefined;
    for (const candidate of res.rows) {
      if (await verifyPassword(password, candidate.pw_hash)) {
        row = candidate;
        break;
      }
    }
    if (!row) {
      loginLimiter.recordFailure(rateKey);
      return reply.code(401).send({ error: { code: "unauthorized", message: "邮箱或密码不正确" } });
    }

    loginLimiter.clear(rateKey);

    const session = await withWorkspaceClient(pool, row.workspace_id, (c) => createSession(c, req, row.id, row.credential_id));
    if (!session) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "登录凭据已失效" } });
    }
    issueSessionCookie(reply, req, session);
    return reply.send({
      ok: true,
      sessionToken: session.token,
      principal: {
        id: row.id,
        handle: row.handle,
        displayName: row.display_name,
        email: row.email,
      },
    });
  });

  app.post("/api/auth/pat-session", async (req, reply) => {
    const bearer = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length).trim()
      : "";
    const auth = bearer.startsWith(PAT_PREFIX) ? await resolveReq(req) : null;
    if (auth?.authKind !== "pat") {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的个人访问令牌" } });
    }
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "仅人类成员可建立浏览器会话" } });
    }
    const session = await withWorkspaceClient(pool, auth.principal.workspace_id, (c) =>
      createSession(c, req, auth.principal.id, auth.credentialId),
    );
    if (!session) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "个人访问令牌已失效" } });
    }
    issueSessionCookie(reply, req, session);
    return reply.send({ ok: true });
  });

  app.post<{ Params: { principalId: string } }>("/api/auth/members/:principalId/password", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) throw new AppError("unauthorized", "缺少或无效的凭据");
    if (auth.principal.kind !== "human") throw new AppError("forbidden", "需要工作区所有者权限");
    const { principalId } = req.params;
    const { email: requestedEmail, password } = (req.body ?? {}) as { email?: unknown; password?: unknown };
    if (typeof password !== "string" || password.length < 8 || password.length > 1024) {
      throw new AppError("bad_request", "密码长度需要为 8–1024 位");
    }
    if (requestedEmail !== undefined && typeof requestedEmail !== "string") {
      throw new AppError("bad_request", "请输入有效的邮箱地址");
    }

    const workspaceId = auth.principal.workspace_id;
    try {
      const email = await withWorkspaceClient(pool, workspaceId, async (c) => {
        if (!await hasWorkspaceRelation(c, auth.principal, "owner") ||
            (auth.actByPrincipal && !await hasWorkspaceRelation(c, auth.actByPrincipal, "owner"))) {
          throw new AppError("forbidden", "需要工作区所有者权限");
        }
        // Serialize provisioning with credential inserts and browser session creation.
        const member = await c.query<{ email: string | null }>(
          `select email from principals where workspace_id = $1 and id = $2 and kind = 'human' and status = 'active'
            for update`, [workspaceId, principalId],
        );
        if (!member.rows[0]) throw new AppError("not_found", "活跃人类成员不存在");
        const { rows: [eligibility] } = await c.query<{ initialized: boolean }>(
          `select exists (select 1 from credentials where principal_id = $1 and revoked_at is null)
               or exists (select 1 from human_sessions where principal_id = $1)
               or exists (select 1 from sso_sessions where principal_id = $1) as initialized`,
          [principalId],
        );
        if (eligibility?.initialized) throw new AppError("conflict", "成员已有登录凭据或登录记录，无法设置初始密码");
        const email = (requestedEmail ?? member.rows[0].email ?? "").trim().toLowerCase();
        if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new AppError("bad_request", "请输入有效的邮箱地址");
        }

        const pwHash = await hashPassword(password);
        await c.query("update principals set email = $2 where id = $1", [principalId, email]);
        await c.query(
          `insert into credentials (id, principal_id, kind, label, token_hash)
           values ($1, $2, 'password', '邮箱密码凭据 (Argon2id)', $3)`,
          [ulid(), principalId, pwHash],
        );
        await recordChange(c, {
          principal: auth.principal, actByPrincipal: auth.actByPrincipal,
          credentialId: auth.credentialId, sessionId: null, pool, traceId: ulid(), audit: { audited: false },
        }, {
          op: "auth.setMemberPassword", riskClass: 3, nodeId: null, payload: { principalId }, inverse: null,
        });
        return email;
      });
      invalidateAuthCache(principalId);
      return reply.send({ ok: true, email });
    } catch (e) {
      if ((e as { constraint?: string }).constraint === "principals_ws_email_uniq") {
        return reply.code(409).send({ error: { code: "conflict", message: "该邮箱已被工作区内其他成员绑定" } });
      }
      throw e;
    }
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
    const body = (req.body ?? {}) as { email?: string; password?: string; currentPassword?: string };
    const email = (body.email ?? auth.principal.email ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return reply.code(400).send({ error: { code: "bad_request", message: "请输入有效的邮箱地址" } });
    }
    if (password.length < 8) {
      return reply.code(400).send({ error: { code: "bad_request", message: "密码长度至少需要 8 位" } });
    }

    // 识别调用者当前会话（若存在），改密后保留当前会话并吊销其他全部会话
    const cookieToken = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    const bearer = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length).trim()
      : null;
    const rawSession =
      (bearer && bearer.startsWith(SESSION_PREFIX) ? bearer : null) ??
      (cookieToken && cookieToken.startsWith(SESSION_PREFIX) ? cookieToken : null);
    const currentSessionHash = rawSession ? sha256Hex(rawSession) : null;

    const pwHash = await hashPassword(password);
    try {
      await withWorkspaceClient(pool, auth.principal.workspace_id, async (c) => {
        const principal = await c.query("select 1 from principals where id = $1 and status = 'active' for no key update", [auth.principal.id]);
        if (!principal.rowCount) throw new AppError("unauthorized", "登录凭据已失效");
        const existingPw = await c.query<{ id: string; token_hash: string }>(
          `select id, token_hash from credentials
            where principal_id = $1 and kind = 'password' and revoked_at is null
            order by created_at desc
            limit 1`,
          [auth.principal.id],
        );
        if (existingPw.rows[0]) {
          const curPw = typeof body.currentPassword === "string" ? body.currentPassword : "";
          if (!curPw || !(await verifyPassword(curPw, existingPw.rows[0].token_hash))) {
            throw new AppError("forbidden", "修改已有密码必须提供正确的当前密码");
          }
        }

        const conflict = await c.query<{ id: string }>(
          `select id from principals
            where workspace_id = $1 and lower(email) = $2 and id <> $3`,
          [auth.principal.workspace_id, email, auth.principal.id],
        );
        if (conflict.rows[0]) {
          throw new AppError("conflict", "该邮箱已被工作空间内其他成员绑定");
        }

        await c.query("update principals set email = $2 where id = $1", [auth.principal.id, email]);
        const credId = ulid();
        await c.query(
          `insert into credentials (id, principal_id, kind, label, token_hash)
           values ($1, $2, 'password', '邮箱密码凭据 (Argon2id)', $3)`,
          [credId, auth.principal.id, pwHash],
        );

        if (currentSessionHash) {
          await c.query(
            `update human_sessions set credential_id = $1
              where principal_id = $2 and session_token_hash = $3 and revoked_at is null`,
            [credId, auth.principal.id, currentSessionHash],
          );
          await c.query(
            `update human_sessions set revoked_at = now()
              where principal_id = $1 and revoked_at is null and session_token_hash <> $2`,
            [auth.principal.id, currentSessionHash],
          );
        } else {
          await c.query(
            "update human_sessions set revoked_at = now() where principal_id = $1 and revoked_at is null",
            [auth.principal.id],
          );
        }

        await c.query(
          "update credentials set revoked_at = now() where principal_id = $1 and kind = 'password' and id <> $2 and revoked_at is null",
          [auth.principal.id, credId],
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

      invalidateAuthCache(auth.principal.id);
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
        const hash = sha256Hex(tok);
        await withSystemClient(pool, async (c) => {
          const res = await c.query<{ workspace_id: string }>(
            `select p.workspace_id from human_sessions hs join principals p on p.id = hs.principal_id
              where hs.session_token_hash = $1 and hs.revoked_at is null`, [hash],
          );
          const workspaceId = res.rows[0]?.workspace_id;
          if (!workspaceId) return;
          await setWorkspaceContext(c, workspaceId);
          await c.query("update human_sessions set revoked_at = now() where session_token_hash = $1 and revoked_at is null", [hash]);
        });
        invalidateAuthCache(hash);
      }
    }
    reply.header("set-cookie", formatSessionCookie("", 0, isSecureReq(req)));
    return reply.send({ ok: true });
  });
}
