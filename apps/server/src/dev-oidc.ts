/**
 * M6-4 本地开发用 OIDC IdP（仅在 SYNO_DEV_OIDC=1 时启用）
 *
 * 实现标准授权码流：
 *   GET  /api/dev-oidc/authorize?client_id=&redirect_uri=&state=&response_type=code
 *        → 302 to redirect_uri?code=<c>&state=<s>
 *   POST /api/dev-oidc/token  (application/x-www-form-urlencoded)
 *        grant_type=authorization_code, code=, client_id=, client_secret=, redirect_uri=
 *        → { id_token, access_token, token_type, expires_in }
 *
 * id_token 是 HS256 JWT，payload 含 sub/email/name。
 * client_secret 用作 HMAC key，与 sso_connections.client_secret 一致。
 */
import type { FastifyInstance } from "fastify";
import { createHmac } from "node:crypto";

/** 待使用的授权码 → { clientId, redirectUri, sub, email, name, createdAt } */
const pendingCodes = new Map<string, {
  clientId: string;
  redirectUri: string;
  sub: string;
  email: string;
  name: string;
  createdAt: number;
}>();

function base64url(s: string): string {
  return Buffer.from(s).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function base64urlBuf(buf: Buffer): string {
  return buf.toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

/** 生成 HS256 JWT */
function mintJwt(payload: Record<string, unknown>, secret: string): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body   = base64url(JSON.stringify(payload));
  const sig    = base64urlBuf(
    createHmac("sha256", secret).update(`${header}.${body}`).digest(),
  );
  return `${header}.${body}.${sig}`;
}

function randomCode(): string {
  return base64urlBuf(Buffer.from(Math.random().toString(36).slice(2).padEnd(18, "0")));
}

export function registerDevOidcRoutes(app: FastifyInstance) {
  if (process.env.SYNO_DEV_OIDC !== "1") return;

  // Add urlencoded parser only if not already registered
  try {
    app.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_req, body, done) => { done(null, body); },
    );
  } catch {
    // already registered elsewhere — that parser will pass the string through
  }

  /**
   * GET /api/dev-oidc/authorize
   * 接受 response_type=code 请求，直接用 query 中的 sub/email/name mock 用户，
   * 或使用默认测试用户，立即重定向回 redirect_uri。
   */
  app.get<{
    Querystring: {
      client_id?: string; redirect_uri?: string; state?: string;
      response_type?: string; sub?: string; email?: string; name?: string;
    };
  }>("/api/dev-oidc/authorize", async (req, reply) => {
    const { client_id, redirect_uri, state, sub, email, name } = req.query;
    if (!client_id || !redirect_uri) {
      return reply.code(400).send({ error: "client_id / redirect_uri 必填" });
    }
    const code = randomCode();
    pendingCodes.set(code, {
      clientId: client_id,
      redirectUri: redirect_uri,
      sub:   sub   ?? "dev-oidc-sub-001",
      email: email ?? "dev-sso@example.com",
      name:  name  ?? "Dev SSO User",
      createdAt: Date.now(),
    });
    const url = new URL(redirect_uri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);
    return reply.redirect(url.toString());
  });

  /**
   * POST /api/dev-oidc/token
   * 交换授权码，返回含 id_token 的 token 响应。
   */
  app.post<{ Body: string | Record<string, string> }>("/api/dev-oidc/token", async (req, reply) => {
    // The app-wide urlencoded parser produces a plain object; fall back to string parse if needed
    let grantType: string | undefined;
    let code: string | undefined;
    let clientId: string | undefined;
    let clientSecret: string;

    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      const b = req.body as Record<string, string>;
      grantType    = b["grant_type"];
      code         = b["code"];
      clientId     = b["client_id"];
      clientSecret = b["client_secret"] ?? "dev-secret";
    } else {
      const raw = typeof req.body === "string" ? req.body : "";
      const params = new URLSearchParams(raw);
      grantType    = params.get("grant_type") ?? undefined;
      code         = params.get("code") ?? undefined;
      clientId     = params.get("client_id") ?? undefined;
      clientSecret = params.get("client_secret") ?? "dev-secret";
    }

    if (grantType !== "authorization_code") {
      return reply.code(400).send({ error: "unsupported_grant_type" });
    }
    if (!code) return reply.code(400).send({ error: "code 必填" });

    const pending = pendingCodes.get(code);
    if (!pending) return reply.code(400).send({ error: "无效或已使用的授权码" });
    pendingCodes.delete(code);

    if (pending.clientId !== clientId) {
      return reply.code(400).send({ error: "client_id 不匹配" });
    }
    if (Date.now() - pending.createdAt > 5 * 60 * 1000) {
      return reply.code(400).send({ error: "授权码已过期" });
    }

    const now = Math.floor(Date.now() / 1000);
    const idToken = mintJwt({
      iss: "http://localhost:8787/api/dev-oidc",
      sub: pending.sub,
      email: pending.email,
      name:  pending.name,
      iat: now,
      exp: now + 3600,
      aud: clientId,
    }, clientSecret);

    reply.header("content-type", "application/json");
    return reply.send({
      id_token: idToken,
      access_token: `dev_at_${code}`,
      token_type: "Bearer",
      expires_in: 3600,
    });
  });
}
