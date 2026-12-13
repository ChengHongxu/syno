import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { AppError, sha256Hex } from "@syno/shared";
import type { Pool } from "pg";
import { withReadClient, withSystemClient, withWorkspaceClient, type PrincipalRow } from "@syno/db";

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

export interface ClientMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface AuthResult {
  principal: PrincipalRow;
  credentialId: string;
  authKind: "pat" | "oauth" | "session";
  resource?: string;
  scope?: string;
  actByPrincipal?: PrincipalRow | null;
  delegationChain?: Array<{ principalId: string; taskId?: string; depth: number }>;
}

export const ACT_SCOPE_PREFIX = "act:";

/** 从 OAuth scope 字符串中解析 RFC 8693 act_by 委托人 ID（格式：`act:<principalId>`） */
export function extractActByPrincipalId(scope: string | null | undefined): string | null {
  if (!scope) return null;
  for (const part of scope.split(/\s+/)) {
    if (part.startsWith(ACT_SCOPE_PREFIX)) {
      const id = part.slice(ACT_SCOPE_PREFIX.length).trim();
      if (id) return id;
    }
  }
  return null;
}

type PrincipalAuthRow = PrincipalRow & {
  credential_id: string;
  last_active_at?: Date | string | null;
  inactivity_freeze_days?: number | null;
  cred_inactivity_days?: number | null;
  cred_last_used_at?: Date | string | null;
  cred_created_at?: Date | string | null;
  cred_expires_at?: Date | string | null;
};

const TOUCH_THROTTLE_MS = 30_000;
const TOUCH_CACHE_MAX = 4096;
const lastTouchCache = new Map<string, { at: number; ip: string | null; ua: string | null }>();

const AUTH_CACHE_TTL_MS = 3_000;
const AUTH_CACHE_MAX = 4096;

interface CachedAuthEntry {
  pool: Pool;
  tokenHash: string;
  principalId: string;
  credentialId: string;
  actByPrincipalId: string | null;
  authKind: "pat" | "oauth" | "session";
  row: PrincipalAuthRow;
  oauthResource?: string;
  oauthScope?: string;
  actByPrincipal?: PrincipalRow | null;
  credExpiresAtMs: number | null;
  expiresAt: number;
}

const authCache = new Map<string, CachedAuthEntry>();
let revocationEpoch = 0;

/**
 * 主动失效内存鉴权缓存（支持按 tokenHash、principalId 或 credentialId 失效；不传参数清空全部）。
 * 在登出、吊销凭据/OAuth 令牌、改密、暂停或重置 Agent 状态时调用。
 */
export function invalidateAuthCache(tokenHashOrPrincipalId?: string): void {
  revocationEpoch++;
  if (!tokenHashOrPrincipalId) {
    authCache.clear();
    return;
  }
  authCache.delete(tokenHashOrPrincipalId);
  for (const [key, entry] of authCache) {
    if (
      entry.principalId === tokenHashOrPrincipalId ||
      entry.credentialId === tokenHashOrPrincipalId ||
      entry.actByPrincipalId === tokenHashOrPrincipalId
    ) {
      authCache.delete(key);
    }
  }
}

function storeAuthCache(entry: CachedAuthEntry, epoch: number): void {
  // 仅缓存人类主体凭据（浏览器页面加载并发突发 10+ 请求 100% 命中）；
  // Agent 主体保持直连 DB 读取最新 trust_level / quota / inactivity_freeze_days，避免治理状态滞后。
  if (entry.row.kind !== "human" || epoch !== revocationEpoch) return;
  if (authCache.size >= AUTH_CACHE_MAX) {
    const firstKey = authCache.keys().next().value;
    if (firstKey) authCache.delete(firstKey);
  }
  authCache.set(entry.tokenHash, entry);
}

function parseOptionalMs(raw: Date | string | null | undefined): number | null {
  if (!raw) return null;
  const ms = raw instanceof Date ? raw.getTime() : new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function normalizeMetaText(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function assertNotInactiveFrozen(row: PrincipalAuthRow, now = Date.now()): void {
  if (
    row.kind === "agent" &&
    typeof row.inactivity_freeze_days === "number" &&
    row.inactivity_freeze_days > 0 &&
    row.last_active_at
  ) {
    const lastActiveMs = new Date(row.last_active_at).getTime();
    if (Number.isFinite(lastActiveMs) && now - lastActiveMs > row.inactivity_freeze_days * 86_400_000) {
      throw new AppError(
        "forbidden",
        `Agent「${row.display_name}」因超过 ${row.inactivity_freeze_days} 天未活跃已被自动冻结，请联系管理员重新激活`,
      );
    }
  }
  if (typeof row.cred_inactivity_days === "number" && row.cred_inactivity_days > 0) {
    const ref = row.cred_last_used_at ?? row.cred_created_at;
    if (ref) {
      const refMs = new Date(ref).getTime();
      if (Number.isFinite(refMs) && now - refMs > row.cred_inactivity_days * 86_400_000) {
        throw new AppError(
          "forbidden",
          `凭据因超过 ${row.cred_inactivity_days} 天未使用已失效，请重新签发`,
        );
      }
    }
  }
}

function touchCredentialAndPrincipal(
  pool: Pool,
  credentialId: string,
  principalId: string,
  workspaceId: string,
  clientMeta?: ClientMeta,
): Promise<void> | void {
  const ip = normalizeMetaText(clientMeta?.ip, 128);
  const ua = normalizeMetaText(clientMeta?.userAgent, 512);
  const now = Date.now();
  const cached = lastTouchCache.get(credentialId);
  const metaChanged =
    (ip !== null && ip !== (cached?.ip ?? null)) ||
    (ua !== null && ua !== (cached?.ua ?? null));

  if (cached && now - cached.at < TOUCH_THROTTLE_MS && !metaChanged) {
    return;
  }

  if (lastTouchCache.size >= TOUCH_CACHE_MAX) {
    const firstKey = lastTouchCache.keys().next().value;
    if (firstKey) lastTouchCache.delete(firstKey);
  }
  lastTouchCache.set(credentialId, {
    at: now,
    ip: ip ?? cached?.ip ?? null,
    ua: ua ?? cached?.ua ?? null,
  });

  // 单条 CTE 合并更新 credentials 与 principals，仅占用 1 个连接池槽位
  const q = withWorkspaceClient(pool, workspaceId, (c) => c.query(
      `with c_upd as (
         update credentials
            set last_used_at = now(),
                last_used_ip = coalesce($2, last_used_ip),
                last_used_ua = coalesce($3, last_used_ua)
          where id = $1
       )
       update principals
          set last_active_at = now()
        where id = $4`,
      [credentialId, ip, ua, principalId],
    ))
    .then(() => undefined)
    .catch(() => undefined);

  // IP / User-Agent 发生真实变更时同步等待落库以保证观测确定性；周期性 30s 刷新异步执行
  if (metaChanged) {
    return q;
  }
}

function normalizeResourceUrl(u: string): string {
  return u.trim().replace(/\/+$/, "");
}

function oauthAudienceMatches(
  oauthResource: string,
  expectedResource?: string | string[],
): boolean {
  if (expectedResource) {
    const allowed = (Array.isArray(expectedResource) ? expectedResource : [expectedResource]).map(
      normalizeResourceUrl,
    );
    return allowed.includes(normalizeResourceUrl(oauthResource));
  }
  const resource = normalizeResourceUrl(oauthResource);
  if (resource.endsWith("/mcp") || resource.endsWith("/api/jarvis/v1")) {
    // Route-specific OAuth audiences are isolated from the general REST API.
    return false;
  }
  return true;
}

async function resolveFromCache(
  pool: Pool,
  tokenHash: string,
  expectedKind: "pat" | "oauth" | "session",
  expectedResource?: string | string[],
  clientMeta?: ClientMeta,
): Promise<AuthResult | null | undefined> {
  const entry = authCache.get(tokenHash);
  if (!entry || entry.pool !== pool || entry.authKind !== expectedKind) {
    return undefined;
  }
  const now = Date.now();
  if (now >= entry.expiresAt || (entry.credExpiresAtMs !== null && now >= entry.credExpiresAtMs)) {
    authCache.delete(tokenHash);
    return undefined;
  }
  if (expectedKind === "oauth" && entry.oauthResource) {
    if (!oauthAudienceMatches(entry.oauthResource, expectedResource)) {
      return null;
    }
  }
  assertNotInactiveFrozen(entry.row, now);
  await touchCredentialAndPrincipal(pool, entry.credentialId, entry.principalId, entry.row.workspace_id, clientMeta);
  if (authCache.get(tokenHash) !== entry) return undefined;
  if (entry.authKind === "oauth") {
    return {
      principal: entry.row,
      credentialId: entry.credentialId,
      authKind: "oauth",
      resource: entry.oauthResource,
      scope: entry.oauthScope,
      ...(entry.actByPrincipal ? { actByPrincipal: entry.actByPrincipal } : {}),
    };
  }
  return {
    principal: entry.row,
    credentialId: entry.credentialId,
    authKind: entry.authKind,
  };
}

async function resolveSessionToken(
  pool: Pool,
  rawToken: string,
  clientMeta?: ClientMeta,
): Promise<AuthResult | null> {
  if (!rawToken.startsWith(SESSION_PREFIX)) return null;
  const hash = sha256Hex(rawToken);
  const cached = await resolveFromCache(pool, hash, "session", undefined, clientMeta);
  if (cached !== undefined) return cached;

  const epoch = revocationEpoch;
  const res = await withSystemClient(pool, (c) => c.query<PrincipalAuthRow>(
    `select p.*, hs.credential_id,
            hs.expires_at as cred_expires_at,
            cr.inactivity_days as cred_inactivity_days,
            cr.last_used_at as cred_last_used_at,
            cr.created_at as cred_created_at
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
  ));
  const row = res.rows[0];
  if (!row) return null;

  assertNotInactiveFrozen(row);
  await touchCredentialAndPrincipal(pool, row.credential_id, row.id, row.workspace_id, clientMeta);

  storeAuthCache({
    pool,
    tokenHash: hash,
    principalId: row.id,
    credentialId: row.credential_id,
    actByPrincipalId: null,
    authKind: "session",
    row,
    credExpiresAtMs: parseOptionalMs(row.cred_expires_at),
    expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
  }, epoch);

  return { principal: row, credentialId: row.credential_id, authKind: "session" };
}

/**
 * Bearer / Session 解析：同时支持个人访问令牌（PAT）、OAuth 2.1 短时效令牌（syno_oat_，含 act_by 委托）
 * 与人类密码登录会话（syno_ses_，可通过 Authorization 头或 HttpOnly Cookie 传递）。
 */
export async function resolveBearer(
  pool: Pool,
  header: string | undefined,
  expectedResource?: string | string[],
  cookieHeader?: string | undefined,
  clientMeta?: ClientMeta,
): Promise<AuthResult | null> {
  if (header?.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();

    if (token.startsWith(PAT_PREFIX)) {
      const hash = sha256Hex(token);
      const cached = await resolveFromCache(pool, hash, "pat", expectedResource, clientMeta);
      if (cached !== undefined) return cached;

      const epoch = revocationEpoch;
      const res = await withSystemClient(pool, (c) => c.query<PrincipalAuthRow>(
        `select p.*, cr.id as credential_id,
                cr.expires_at as cred_expires_at,
                cr.inactivity_days as cred_inactivity_days,
                cr.last_used_at as cred_last_used_at,
                cr.created_at as cred_created_at
           from credentials cr
           join principals p on p.id = cr.principal_id
          where cr.token_hash = $1
            and cr.kind = 'pat'
            and cr.revoked_at is null
            and (cr.expires_at is null or cr.expires_at > now())
            and p.status = 'active'
          limit 1`,
        [hash],
      ));
      const row = res.rows[0];
      if (!row) return null;

      assertNotInactiveFrozen(row);
      await touchCredentialAndPrincipal(pool, row.credential_id, row.id, row.workspace_id, clientMeta);

      storeAuthCache({
        pool,
        tokenHash: hash,
        principalId: row.id,
        credentialId: row.credential_id,
        actByPrincipalId: null,
        authKind: "pat",
        row,
        credExpiresAtMs: parseOptionalMs(row.cred_expires_at),
        expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
      }, epoch);

      return { principal: row, credentialId: row.credential_id, authKind: "pat" };
    }

    if (token.startsWith(SESSION_PREFIX)) {
      if (expectedResource) return null; // MCP 端点仅接受 PAT 或受众绑定的 OAuth 令牌
      return resolveSessionToken(pool, token, clientMeta);
    }

    if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
      const hash = sha256Hex(token);
      const cached = await resolveFromCache(pool, hash, "oauth", expectedResource, clientMeta);
      if (cached !== undefined) return cached;

      const epoch = revocationEpoch;
      const res = await withSystemClient(pool, (c) => c.query<
        PrincipalAuthRow & { oauth_resource: string; oauth_scope: string }
      >(
        `select p.*, cr.id as credential_id,
                cr.expires_at as cred_expires_at,
                cr.inactivity_days as cred_inactivity_days,
                cr.last_used_at as cred_last_used_at,
                cr.created_at as cred_created_at,
                ot.resource as oauth_resource,
                ot.scope as oauth_scope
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
      ));
      const row = res.rows[0];
      if (!row) return null;

      if (!oauthAudienceMatches(row.oauth_resource, expectedResource)) {
        return null;
      }

      assertNotInactiveFrozen(row);

      let actByPrincipal: PrincipalRow | null = null;
      const actById = extractActByPrincipalId(row.oauth_scope);
      if (actById) {
        const actRes = await withReadClient(pool, row.workspace_id, (c) => c.query<PrincipalRow>(
          `select * from principals
            where id = $1 and workspace_id = $2 and status = 'active'
            limit 1`,
          [actById, row.workspace_id],
        ));
        actByPrincipal = actRes.rows[0] ?? null;
        if (!actByPrincipal) {
          // 委托人已停用或不存在，fail-closed 拒绝该委托令牌
          return null;
        }
      }

      await touchCredentialAndPrincipal(pool, row.credential_id, row.id, row.workspace_id, clientMeta);

      storeAuthCache({
        pool,
        tokenHash: hash,
        principalId: row.id,
        credentialId: row.credential_id,
        actByPrincipalId: actByPrincipal?.id ?? null,
        authKind: "oauth",
        row,
        oauthResource: row.oauth_resource,
        oauthScope: row.oauth_scope,
        actByPrincipal,
        credExpiresAtMs: parseOptionalMs(row.cred_expires_at),
        expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
      }, epoch);

      return {
        principal: row,
        credentialId: row.credential_id,
        authKind: "oauth",
        resource: row.oauth_resource,
        scope: row.oauth_scope,
        ...(actByPrincipal ? { actByPrincipal } : {}),
      };
    }
  }

  // 回退读取 HttpOnly Session Cookie（仅用于同站 Web API，不向 /mcp 开放防跨站伪造）
  if (!expectedResource && cookieHeader) {
    const cookieToken = parseCookieValue(cookieHeader, SESSION_COOKIE_NAME);
    if (cookieToken) {
      return resolveSessionToken(pool, cookieToken, clientMeta);
    }
  }

  return null;
}
