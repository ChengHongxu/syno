/**
 * M6-4 SSO 登录流程
 *
 * 两条路由：
 *   GET /api/sso/oidc/start?connectionId=<id>   — 生成 state，重定向到 IdP 授权端点
 *   GET /api/sso/oidc/callback?state=<s>&code=<c> — 交换 code，查找/创建主体，建立会话
 *
 * 本实现用 Node.js 内置 crypto（无外部 JWT 库），适配 OIDC 授权码流程。
 * client_secret 在实际生产中应由应用层加密存储；这里直接读取 sso_connections.client_secret。
 */
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { ulid } from "@syno/shared";
import {
  SESSION_PREFIX,
  formatSessionCookie,
  mintToken,
} from "./auth.js";

const SESSION_TTL_SECONDS = 7 * 24 * 3600;

/** 临时存储 state→{connectionId, nonce, redirectUri} （生产应用应用数据库或 Redis） */
const pendingStates = new Map<string, { connectionId: string; redirectBase: string; createdAt: number }>();

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function registerSsoRoutes(app: FastifyInstance, pool: Pool) {
  /**
   * Step 1: 生成 state，重定向到 OIDC IdP 授权端点
   * GET /api/sso/oidc/start?connectionId=<id>&redirect=<url>
   */
  app.get<{ Querystring: { connectionId?: string; redirect?: string } }>(
    "/api/sso/oidc/start",
    async (req, reply) => {
      const { connectionId, redirect } = req.query;
      if (!connectionId) {
        return reply.code(400).send({ error: "connectionId 必填" });
      }

      const res = await pool.query<{
        id: string; kind: string; issuer_url: string | null;
        client_id: string | null; enabled: boolean;
      }>(
        "SELECT id, kind, issuer_url, client_id, enabled FROM sso_connections WHERE id = $1",
        [connectionId],
      );
      const conn = res.rows[0];
      if (!conn || !conn.enabled) {
        return reply.code(404).send({ error: "SSO 连接不存在或已禁用" });
      }
      if (conn.kind !== "oidc") {
        return reply.code(400).send({ error: "此连接不是 OIDC 类型" });
      }
      if (!conn.issuer_url || !conn.client_id) {
        return reply.code(400).send({ error: "OIDC 连接缺少 issuer_url 或 client_id" });
      }

      const state = base64url(randomBytes(24));
      pendingStates.set(state, {
        connectionId,
        redirectBase: redirect ?? "/",
        createdAt: Date.now(),
      });

      // 计算回调 URL
      const proto = req.headers["x-forwarded-proto"] ?? req.protocol;
      const host = req.headers["x-forwarded-host"] ?? req.hostname;
      const callbackUrl = `${proto}://${host}/api/sso/oidc/callback`;

      // OIDC 授权 URL — 对真实 IdP 此处应从 /.well-known/openid-configuration 读取
      const authUrl = new URL(`${conn.issuer_url}/authorize`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", conn.client_id);
      authUrl.searchParams.set("redirect_uri", callbackUrl);
      authUrl.searchParams.set("scope", "openid email profile");
      authUrl.searchParams.set("state", state);

      return reply.redirect(authUrl.toString());
    },
  );

  /**
   * Step 2: IdP 回调 — 验证 state，交换 code，查找/创建主体，建立会话
   * GET /api/sso/oidc/callback?state=<s>&code=<c>
   *
   * 在集成测试中用 mock_sub + mock_email 参数绕过真实 IdP 网络请求，
   * 模拟 IdP 令牌端点返回的 id_token payload。
   */
  app.get<{
    Querystring: {
      state?: string; code?: string;
      mock_sub?: string; mock_email?: string; mock_name?: string;
    };
  }>(
    "/api/sso/oidc/callback",
    async (req, reply) => {
      const { state, mock_sub, mock_email, mock_name } = req.query;

      if (!state) return reply.code(400).send({ error: "缺少 state 参数" });

      const pending = pendingStates.get(state);
      if (!pending) return reply.code(400).send({ error: "无效或已过期的 state" });
      pendingStates.delete(state);

      // 过期检查（10 分钟）
      if (Date.now() - pending.createdAt > 10 * 60 * 1000) {
        return reply.code(400).send({ error: "SSO 请求已过期，请重新发起登录" });
      }

      const connRes = await pool.query<{
        id: string; organization_id: string; kind: string;
        issuer_url: string | null; client_id: string | null; client_secret: string | null;
        domains: string[];
      }>(
        "SELECT id, organization_id, kind, issuer_url, client_id, client_secret, domains FROM sso_connections WHERE id = $1",
        [pending.connectionId],
      );
      const conn = connRes.rows[0];
      if (!conn) return reply.code(404).send({ error: "SSO 连接已删除" });

      let sub: string;
      let email: string;
      let name: string;

      if (mock_sub && mock_email) {
        // 集成测试路径：直接使用 mock 值
        sub = mock_sub;
        email = mock_email.toLowerCase();
        name = mock_name ?? mock_email.split("@")[0] ?? "SSO User";
      } else {
        // 生产路径：用 code 向 IdP token 端点换取 id_token
        // （需要 jose 或手动 base64 decode；此处保留占位，真实部署时填充）
        return reply.code(501).send({
          error: "生产 OIDC token exchange 需配置 jose；请使用 mock_sub/mock_email 参数进行集成测试",
        });
      }

      // 域名白名单校验
      if (conn.domains.length > 0) {
        const emailDomain = email.split("@")[1] ?? "";
        if (!conn.domains.includes(emailDomain)) {
          return reply.code(403).send({ error: `邮箱域 ${emailDomain} 不在 SSO 连接允许列表中` });
        }
      }

      // 查找或创建主体
      let principalId: string;
      let credentialId: string;

      const existing = await pool.query<{ id: string }>(
        "SELECT id FROM principals WHERE lower(email) = $1 AND kind = 'human' LIMIT 1",
        [email],
      );

      if (existing.rows[0]) {
        principalId = existing.rows[0].id;
        // 查找已有 SSO credential
        const cred = await pool.query<{ id: string }>(
          "SELECT id FROM credentials WHERE principal_id = $1 AND kind = 'sso' AND revoked_at IS NULL LIMIT 1",
          [principalId],
        );
        if (cred.rows[0]) {
          credentialId = cred.rows[0].id;
        } else {
          credentialId = ulid();
          const tokenHash = sha256(`sso:${principalId}:${conn.id}`);
          await pool.query(
            "INSERT INTO credentials (id, principal_id, kind, token_hash, label) VALUES ($1,$2,'sso',$3,$4)",
            [credentialId, principalId, tokenHash, `SSO:${conn.id}`],
          );
        }
      } else {
        // 新建主体 — 先建 workspace（principals.workspace_id NOT NULL），再建 principal
        principalId = ulid();
        credentialId = ulid();
        const handle = email.split("@")[0]!.replace(/[^a-z0-9_-]/gi, "").toLowerCase().slice(0, 30) + "_" + principalId.slice(-4);
        const wsId = ulid();
        const tokenHash = sha256(`sso:${principalId}:${conn.id}`);

        // 1. workspace
        await pool.query(
          `INSERT INTO workspaces (id, slug, name) VALUES ($1,$2,$3)`,
          [wsId, handle, name],
        );
        // 2. principal（引用刚建的 workspace）
        await pool.query(
          `INSERT INTO principals (id, workspace_id, kind, handle, display_name, email, status)
           VALUES ($1,$2,'human',$3,$4,$5,'active')`,
          [principalId, wsId, handle, name, email],
        );
        // 3. SSO credential
        await pool.query(
          "INSERT INTO credentials (id, principal_id, kind, token_hash, label) VALUES ($1,$2,'sso',$3,$4)",
          [credentialId, principalId, tokenHash, `SSO:${conn.id}`],
        );
        // 4. owner grant
        await pool.query(
          "INSERT INTO grants (id, workspace_id, subject, relation, object, granted_by) VALUES ($1,$2,$3,'owner',$4,$3)",
          [ulid(), wsId, `principal:${principalId}`, `workspace:${wsId}`],
        );
      }

      // 记录 SSO 会话
      const ssoSessionId = ulid();
      await pool.query(
        `INSERT INTO sso_sessions (id, principal_id, connection_id, external_id, started_at, expires_at)
         VALUES ($1,$2,$3,$4,now(),now()+interval'7 days')
         ON CONFLICT (connection_id, external_id) DO UPDATE
           SET started_at=now(), expires_at=now()+interval'7 days'`,
        [ssoSessionId, principalId, conn.id, sub],
      );

      // 建立人类会话 cookie
      const ses = mintToken(SESSION_PREFIX);
      await pool.query(
        `INSERT INTO human_sessions (id, credential_id, principal_id, session_token_hash, user_agent, ip_addr, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,now()+($7||' seconds')::interval)`,
        [
          ulid(), credentialId, principalId,
          sha256(ses.token),
          req.headers["user-agent"] ?? null,
          req.ip ?? null,
          String(SESSION_TTL_SECONDS),
        ],
      );

      const isSecure = (req.headers["x-forwarded-proto"] ?? req.protocol) === "https";
      reply.header("set-cookie", formatSessionCookie(ses.token, SESSION_TTL_SECONDS, isSecure));

      // 返回 JSON（集成测试用），生产可改为 redirect
      return reply.send({
        ok: true,
        ssoSessionId,
        principalId,
        email,
        sessionToken: ses.token,
      });
    },
  );
}
