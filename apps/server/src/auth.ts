import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { sha256Hex } from "@syno/shared";
import type { Pool } from "pg";
import type { PrincipalRow } from "@syno/db";

const argon2Async = promisify(argon2);

export const PAT_PREFIX = "syno_pat_";
export const OAUTH_ACCESS_PREFIX = "syno_oat_";
export const OAUTH_REFRESH_PREFIX = "syno_ort_";
export const SESSION_PREFIX = "syno_ses_";
export const SESSION_COOKIE_NAME = "syno_session";

const ARGON2_MEMORY = 65_536; // 64 MiB
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 1;
const ARGON2_TAG_LENGTH = 32;

/** 生成一个令牌。明文只在创建时返回一次，库里只存 sha256。 */
export function mintToken(prefix = PAT_PREFIX): { token: string; hash: string } {
  const token = `${prefix}${randomBytes(32).toString("base64url")}`;
  return { token, hash: sha256Hex(token) };
}

/**
 * 使用 Argon2id 计算密码哈希（PHC 标准编码格式）。
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await argon2Async("argon2id", {
    message: Buffer.from(password, "utf8"),
    nonce: salt,
    parallelism: ARGON2_PARALLELISM,
    tagLength: ARGON2_TAG_LENGTH,
    memory: ARGON2_MEMORY,
    passes: ARGON2_PASSES,
  });
  return `$argon2id$v=19$m=${ARGON2_MEMORY},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

/**
 * 常量时间校验 Argon2id 密码哈希。
 */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  // ["", "argon2id", "v=19", "m=...,t=...,p=...", salt, hash]
  if (parts.length !== 6 || parts[1] !== "argon2id") return false;
  const params = Object.fromEntries(
    (parts[3] ?? "").split(",").map((kv) => {
      const [k, v] = kv.split("=");
      return [k, Number(v)];
    }),
  );
  const memory = Number(params.m) || ARGON2_MEMORY;
  const passes = Number(params.t) || ARGON2_PASSES;
  const parallelism = Number(params.p) || ARGON2_PARALLELISM;
  const salt = Buffer.from(parts[4] ?? "", "base64url");
  const expected = Buffer.from(parts[5] ?? "", "base64url");
  if (salt.length < 8 || expected.length < 16) return false;

  const actual = await argon2Async("argon2id", {
    message: Buffer.from(password, "utf8"),
    nonce: salt,
    parallelism,
    tagLength: expected.length,
    memory,
    passes,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

export function formatSessionCookie(token: string, maxAgeSeconds: number, secure = false): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export interface AuthResult {
  principal: PrincipalRow;
  credentialId: string;
  authKind: "pat" | "oauth" | "session";
  resource?: string;
  scope?: string;
}

function normalizeResourceUrl(u: string): string {
  return u.trim().replace(/\/+$/, "");
}

async function resolveSessionToken(pool: Pool, rawToken: string): Promise<AuthResult | null> {
  if (!rawToken.startsWith(SESSION_PREFIX)) return null;
  const hash = sha256Hex(rawToken);
  const res = await pool.query<PrincipalRow & { credential_id: string }>(
    `select p.*, hs.credential_id
       from human_sessions hs
       join principals p on p.id = hs.principal_id
       join credentials cr on cr.id = hs.credential_id
      where hs.session_token_hash = $1
        and hs.revoked_at is null
        and hs.expires_at > now()
        and cr.revoked_at is null
        and p.status = 'active'
      limit 1`,
    [hash],
  );
  const row = res.rows[0];
  if (!row) return null;

  void pool
    .query("update credentials set last_used_at = now() where id = $1", [row.credential_id])
    .catch(() => {});

  return { principal: row, credentialId: row.credential_id, authKind: "session" };
}

/**
 * Bearer / Session 解析：同时支持个人访问令牌（PAT）、OAuth 2.1 短时效令牌（syno_oat_）
 * 与人类密码登录会话（syno_ses_，可通过 Authorization 头或 HttpOnly Cookie 传递）。
 */
export async function resolveBearer(
  pool: Pool,
  header: string | undefined,
  expectedResource?: string | string[],
  cookieHeader?: string | undefined,
): Promise<AuthResult | null> {
  if (header?.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();

    if (token.startsWith(PAT_PREFIX)) {
      const hash = sha256Hex(token);
      const res = await pool.query<PrincipalRow & { credential_id: string }>(
        `select p.*, cr.id as credential_id
           from credentials cr
           join principals p on p.id = cr.principal_id
          where cr.token_hash = $1
            and cr.kind = 'pat'
            and cr.revoked_at is null
            and (cr.expires_at is null or cr.expires_at > now())
            and p.status = 'active'
          limit 1`,
        [hash],
      );
      const row = res.rows[0];
      if (!row) return null;

      void pool
        .query("update credentials set last_used_at = now() where id = $1", [row.credential_id])
        .catch(() => {});

      return { principal: row, credentialId: row.credential_id, authKind: "pat" };
    }

    if (token.startsWith(SESSION_PREFIX)) {
      if (expectedResource) return null; // MCP 端点仅接受 PAT 或受众绑定的 OAuth 令牌
      return resolveSessionToken(pool, token);
    }

    if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
      const hash = sha256Hex(token);
      const res = await pool.query<
        PrincipalRow & { credential_id: string; oauth_resource: string; oauth_scope: string }
      >(
        `select p.*, cr.id as credential_id, ot.resource as oauth_resource, ot.scope as oauth_scope
           from credentials cr
           join oauth_tokens ot on ot.credential_id = cr.id
           join principals p on p.id = cr.principal_id
          where cr.token_hash = $1
            and cr.kind = 'oauth'
            and cr.revoked_at is null
            and ot.revoked_at is null
            and (cr.expires_at is null or cr.expires_at > now())
            and p.status = 'active'
          limit 1`,
        [hash],
      );
      const row = res.rows[0];
      if (!row) return null;

      if (expectedResource) {
        const allowed = (Array.isArray(expectedResource) ? expectedResource : [expectedResource]).map(
          normalizeResourceUrl,
        );
        if (!allowed.includes(normalizeResourceUrl(row.oauth_resource))) {
          return null;
        }
      } else if (normalizeResourceUrl(row.oauth_resource).endsWith("/mcp")) {
        // 受众隔离：受限于 /mcp 资源的 OAuth 令牌禁止跨受众调用通用 REST /api/* 路由
        return null;
      }

      void pool
        .query("update credentials set last_used_at = now() where id = $1", [row.credential_id])
        .catch(() => {});

      return {
        principal: row,
        credentialId: row.credential_id,
        authKind: "oauth",
        resource: row.oauth_resource,
        scope: row.oauth_scope,
      };
    }
  }

  // 回退读取 HttpOnly Session Cookie（仅用于同站 Web API，不向 /mcp 开放防跨站伪造）
  if (!expectedResource && cookieHeader) {
    const cookieToken = parseCookieValue(cookieHeader, SESSION_COOKIE_NAME);
    if (cookieToken) {
      return resolveSessionToken(pool, cookieToken);
    }
  }

  return null;
}
