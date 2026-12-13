/**
 * M3 OAuth 2.1 + DCR（动态客户端注册）与 MCP 远程接入「安装即授权」（docs/02-architecture.md §6.1）。
 *
 * 严格实现的标准与安全边界：
 * 1. RFC 9728 Protected Resource Metadata：`GET /.well-known/oauth-protected-resource`
 * 2. RFC 8414 Authorization Server Metadata：`GET /.well-known/oauth-authorization-server`
 * 3. RFC 7591 Dynamic Client Registration：`POST /oauth/register`（同时兼容 CIMD HTTPS URL client_id）
 * 4. OAuth 2.1 授权码 + 强制 PKCE S256 + RFC 8707 `resource` 绑定 + RFC 9207 `iss` 回调参数
 * 5. 「安装即授权」中文同意页：人类核验身份后一键新建或绑定 Agent，按 D10 选择三档预设权限（仅查看/可提建议/可编辑）、空间范围与有效期限
 * 6. 短时效 Access Token（15 分钟，`syno_oat_`）+ Refresh Token 轮换（`syno_ort_`）+ RFC 7009 令牌吊销，绝不 passthrough 外部令牌
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withReadClient, withSystemClient, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import {
  assertAccess,
  isPrivateOrReservedIp,
  recordChange,
  type OpContext,
  type OperationRegistry,
  type Relation,
} from "@syno/operations";
import { AppError, sha256Hex, ulid } from "@syno/shared";
import {
  invalidateAuthCache,
  mintToken,
  OAUTH_ACCESS_PREFIX,
  OAUTH_REFRESH_PREFIX,
  type AuthResult,
} from "./auth.js";
import type { Config } from "./config.js";

const ACCESS_TOKEN_TTL_SEC = 900; // 15 分钟（见架构 §6.1）
const AUTH_CODE_TTL_SEC = 300; // 5 分钟单次有效
const DEFAULT_REFRESH_DAYS = 30;
const CIMD_FETCH_TIMEOUT_MS = 5_000;
const CIMD_MAX_BODY_BYTES = 64 * 1024; // 64 KiB
const CIMD_CACHE_TTL_MS = 5 * 60_000; // 5 分钟内存验证缓存
const CIMD_MAX_CLIENT_NAME_LEN = 100;
const CIMD_MAX_REDIRECT_URIS = 32;
const DEFAULT_DCR_RATE_LIMIT_MAX = 20;
const DEFAULT_DCR_RATE_LIMIT_WINDOW_MS = 15 * 60_000;

export function effectiveBaseUrl(req: FastifyRequest, cfg: Config): string {
  if (process.env.PUBLIC_BASE_URL) {
    return cfg.publicBaseUrl.replace(/\/+$/, "");
  }
  const fwdProto = req.headers["x-forwarded-proto"];
  const proto = typeof fwdProto === "string" && fwdProto ? fwdProto.split(",")[0]!.trim() : "http";
  const fwdHost = req.headers["x-forwarded-host"];
  const host =
    (typeof fwdHost === "string" && fwdHost ? fwdHost.split(",")[0]!.trim() : req.headers.host) ??
    new URL(cfg.publicBaseUrl).host;
  return `${proto}://${host}`.replace(/\/+$/, "");
}

/** 计算当前请求可接受的 MCP resource 标识（生产仅认配置域名；本地回环开发期同时兼容 Vite 代理端口） */
export function allowedMcpResources(req: FastifyRequest, cfg: Config): string[] {
  const base = effectiveBaseUrl(req, cfg);
  const set = new Set<string>([normalizeUrl(`${base}/mcp`), normalizeUrl(cfg.mcpResource)]);
  try {
    const pub = new URL(cfg.publicBaseUrl);
    if (pub.hostname === "localhost" || pub.hostname === "127.0.0.1") {
      const fwdHost = req.headers["x-forwarded-host"];
      const reqHost =
        (typeof fwdHost === "string" && fwdHost ? fwdHost.split(",")[0]!.trim() : req.headers.host) ??
        "";
      if (reqHost && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqHost)) {
        set.add(normalizeUrl(`http://${reqHost}/mcp`));
      }
    }
  } catch {
    /* ignore */
  }
  return Array.from(set);
}

export const JARVIS_RESOURCE_PATH = "/api/jarvis/v1";

export function allowedJarvisResources(req: FastifyRequest, cfg: Config): string[] {
  return [effectiveBaseUrl(req, cfg) + JARVIS_RESOURCE_PATH, cfg.publicBaseUrl + JARVIS_RESOURCE_PATH];
}

function normalizeUrl(u: string): string {
  return u.trim().replace(/\/+$/, "");
}

/** OAuth 2.1 重定向 URI 校验：仅允许无 fragment 的 https:// 或本地回环 http://localhost / 127.0.0.1 / [::1] */
export function isValidOAuthRedirectUri(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") {
    const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1";
  }
  return false;
}

function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(expectedChallenge, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface ClientRow {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string;
  client_uri: string | null;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: string;
  registration_kind: "dcr" | "cimd" | "static";
}

export interface CimdFetchDeps {
  /** 自定义 DNS 解析器（供测试注入，默认使用 node:dns/promises lookup） */
  lookupHost?: (hostname: string) => Promise<Array<{ address: string }>>;
  /** 自定义 HTTP 抓取器（供测试注入，默认使用全局 fetch） */
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface VerifiedCimdMetadata {
  clientId: string;
  clientName: string;
  clientUri: string | null;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: "none";
}

export interface OAuthRouteOptions {
  cimdDeps?: CimdFetchDeps;
  dcrRateLimit?: {
    max?: number;
    windowMs?: number;
  };
}

let cimdTestDepsOverride: CimdFetchDeps | null = null;
const cimdVerifiedAt = new Map<string, number>();

/** 仅供测试注入确定性的 CIMD DNS/HTTP 桩，避免依赖公网；传 null 恢复默认真实网络 */
export function setCimdFetchDepsForTest(deps: CimdFetchDeps | null): void {
  cimdTestDepsOverride = deps;
  cimdVerifiedAt.clear();
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 内存级按 IP 固定窗口限流器：防止未认证 DCR 端点被恶意刷库 */
class FixedWindowIpRateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  check(ip: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    if (this.hits.size > 2_000) {
      for (const [k, v] of this.hits) {
        if (v.resetAt <= now) this.hits.delete(k);
      }
      if (this.hits.size > 10_000) {
        const firstKey = this.hits.keys().next().value;
        if (firstKey !== undefined) this.hits.delete(firstKey);
      }
    }

    const cur = this.hits.get(ip);
    if (!cur || cur.resetAt <= now) {
      this.hits.set(ip, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }
    if (cur.count >= this.max) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((cur.resetAt - now) / 1000)),
      };
    }
    cur.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }
}

function isSafeHttpUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.username || u.password) return false;
  return true;
}

/** 校验 CIMD client_id URL 格式与 SSRF 边界（仅允许公网 HTTPS、无 fragment、无 userinfo、带路径） */
async function validateCimdUrlWithSsrf(
  clientId: string,
  deps?: CimdFetchDeps,
): Promise<URL | null> {
  if (!clientId || clientId.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(clientId);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.hash) return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.pathname || parsed.pathname === "/") return null;

  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return null;
  }

  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) return null;
    return parsed;
  }

  const lookupHost = deps?.lookupHost ?? ((h: string) => lookup(h, { all: true }));
  let records: Array<{ address: string }>;
  try {
    records = await lookupHost(host);
  } catch {
    return null;
  }
  if (!Array.isArray(records) || records.length === 0) return null;
  for (const rec of records) {
    if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
      return null;
    }
  }
  return parsed;
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<string | null> {
  const cl = response.headers.get("content-length");
  if (cl !== null && cl !== "") {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
  }

  const body = response.body;
  if (!body) {
    try {
      const text = await response.text();
      return Buffer.byteLength(text, "utf8") > maxBytes ? null : text;
    } catch {
      return null;
    }
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * 真实抓取并按 MCP CIMD 规范严格校验客户端元数据文档（fail-closed）：
 * - 强制 HTTPS、无 fragment、无 userinfo、禁止重定向（防 SSRF 跳转）、SSRF IP/DNS 拦截
 * - 5s 超时、64 KiB 响应体硬上限、HTTP 200 + JSON
 * - 严格校验 doc.client_id === clientId、redirect_uris 精确匹配且全部合法、client_name 有界非空、可选 client_uri 合法
 */
export async function fetchAndVerifyCimdMetadata(
  clientId: string,
  redirectUri: string,
  deps?: CimdFetchDeps,
): Promise<VerifiedCimdMetadata | null> {
  if (!isValidOAuthRedirectUri(redirectUri)) return null;
  const effectiveDeps = deps ?? cimdTestDepsOverride ?? undefined;
  const parsed = await validateCimdUrlWithSsrf(clientId, effectiveDeps);
  if (!parsed) return null;

  const fetchFn = effectiveDeps?.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(parsed.toString(), {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": "Syno-OAuth-CIMD/0.1",
      },
      redirect: "error",
      signal: AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS),
    });
  } catch {
    return null;
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType && !contentType.includes("json")) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const rawText = await readBoundedBody(response, CIMD_MAX_BODY_BYTES);
  if (rawText === null) return null;

  let doc: Record<string, unknown>;
  try {
    const parsedJson: unknown = JSON.parse(rawText);
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return null;
    }
    doc = parsedJson as Record<string, unknown>;
  } catch {
    return null;
  }

  if (typeof doc.client_id !== "string" || doc.client_id !== clientId) {
    return null;
  }

  if (
    !Array.isArray(doc.redirect_uris) ||
    doc.redirect_uris.length === 0 ||
    doc.redirect_uris.length > CIMD_MAX_REDIRECT_URIS
  ) {
    return null;
  }
  const redirectUris: string[] = [];
  for (const item of doc.redirect_uris) {
    if (typeof item !== "string" || !isValidOAuthRedirectUri(item)) {
      return null;
    }
    if (!redirectUris.includes(item)) {
      redirectUris.push(item);
    }
  }
  if (!redirectUris.includes(redirectUri)) {
    return null;
  }

  if (typeof doc.client_name !== "string") return null;
  const clientName = doc.client_name.trim();
  if (clientName.length === 0 || clientName.length > CIMD_MAX_CLIENT_NAME_LEN) {
    return null;
  }

  let clientUri: string | null = parsed.origin;
  if (doc.client_uri !== undefined && doc.client_uri !== null) {
    if (typeof doc.client_uri !== "string" || !isSafeHttpUrl(doc.client_uri)) {
      return null;
    }
    clientUri = doc.client_uri;
  }

  if (
    doc.token_endpoint_auth_method !== undefined &&
    doc.token_endpoint_auth_method !== "none"
  ) {
    return null;
  }

  let grantTypes = ["authorization_code", "refresh_token"];
  if (doc.grant_types !== undefined) {
    if (
      !Array.isArray(doc.grant_types) ||
      doc.grant_types.length === 0 ||
      !doc.grant_types.every((g): g is string => typeof g === "string") ||
      !doc.grant_types.includes("authorization_code")
    ) {
      return null;
    }
    grantTypes = doc.grant_types.filter(
      (g) => g === "authorization_code" || g === "refresh_token",
    );
  }

  let responseTypes = ["code"];
  if (doc.response_types !== undefined) {
    if (
      !Array.isArray(doc.response_types) ||
      !doc.response_types.every((r): r is string => typeof r === "string") ||
      !doc.response_types.includes("code")
    ) {
      return null;
    }
    responseTypes = ["code"];
  }

  return {
    clientId,
    clientName,
    clientUri,
    redirectUris,
    grantTypes,
    responseTypes,
    tokenEndpointAuthMethod: "none",
  };
}

export async function resolveOrRegisterCimdClient(
  pool: Pool,
  clientId: string,
  redirectUri: string,
  deps?: CimdFetchDeps,
): Promise<ClientRow | null> {
  const existing = await pool.query<ClientRow>(
    "select * from oauth_clients where client_id = $1",
    [clientId],
  );
  const existingRow = existing.rows[0];
  if (existingRow) {
    if (existingRow.registration_kind !== "cimd") {
      return existingRow;
    }
    const verifiedAt = cimdVerifiedAt.get(clientId);
    const allowedRedirects = Array.isArray(existingRow.redirect_uris) ? existingRow.redirect_uris : [];
    if (
      verifiedAt !== undefined &&
      Date.now() - verifiedAt < CIMD_CACHE_TTL_MS &&
      allowedRedirects.includes(redirectUri)
    ) {
      return existingRow;
    }
  }

  // 非 HTTPS URL client_id 不走 CIMD
  if (!clientId.startsWith("https://")) return null;

  const verified = await fetchAndVerifyCimdMetadata(clientId, redirectUri, deps);
  if (!verified) return null;

  const upserted = await pool.query<ClientRow>(
    `insert into oauth_clients
      (client_id, client_name, client_uri, redirect_uris, grant_types, response_types, registration_kind, token_endpoint_auth_method)
     values ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, 'cimd', 'none')
     on conflict (client_id) do update set
       client_name = excluded.client_name,
       client_uri = excluded.client_uri,
       redirect_uris = excluded.redirect_uris,
       grant_types = excluded.grant_types,
       response_types = excluded.response_types
     returning *`,
    [
      verified.clientId,
      verified.clientName,
      verified.clientUri,
      JSON.stringify(verified.redirectUris),
      JSON.stringify(verified.grantTypes),
      JSON.stringify(verified.responseTypes),
    ],
  );
  cimdVerifiedAt.set(verified.clientId, Date.now());
  return upserted.rows[0] ?? null;
}

async function recordOAuthAuditForPrincipal(
  c: PoolClient,
  pool: Pool,
  principalId: string,
  credentialId: string | null,
  entry: {
    op: string;
    riskClass: 0 | 1 | 2 | 3;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  const pRes = await c.query<PrincipalRow>(
    "select * from principals where id = $1",
    [principalId],
  );
  const principal = pRes.rows[0];
  if (!principal) return;
  const ctx: OpContext = {
    principal,
    credentialId,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
  await recordChange(c, ctx, {
    op: entry.op,
    riskClass: entry.riskClass,
    nodeId: null,
    payload: entry.payload,
    inverse: null,
  });
}

export function registerOAuthRoutes(
  app: FastifyInstance,
  cfg: Config,
  pool: Pool,
  _registry: OperationRegistry,
  resolve: (
    h: string | undefined,
    expectedResource?: string | string[],
    cookie?: string | undefined,
  ) => Promise<AuthResult | null>,
  opts?: OAuthRouteOptions,
) {
  const dcrLimiter = new FixedWindowIpRateLimiter(
    opts?.dcrRateLimit?.max ?? positiveIntEnv("SYNO_OAUTH_DCR_RATE_LIMIT_MAX", DEFAULT_DCR_RATE_LIMIT_MAX),
    opts?.dcrRateLimit?.windowMs ??
      positiveIntEnv("SYNO_OAUTH_DCR_RATE_LIMIT_WINDOW_MS", DEFAULT_DCR_RATE_LIMIT_WINDOW_MS),
  );
  // 支持标准 OAuth 2.1 的 application/x-www-form-urlencoded 请求体
  if (!app.hasContentTypeParser("application/x-www-form-urlencoded")) {
    app.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_req, body, done) => {
        try {
          const parsed = Object.fromEntries(new URLSearchParams(String(body)));
          done(null, parsed);
        } catch (err) {
          done(err as Error, undefined);
        }
      },
    );
  }

  const sendProtectedResourceMeta = async (req: FastifyRequest) => {
    const base = effectiveBaseUrl(req, cfg);
    return {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools", "mcp:resources", "mcp:prompts"],
      resource_documentation: `${base}/api/openapi.json`,
    };
  };

  // RFC 9728 Protected Resource Metadata
  app.get("/.well-known/oauth-protected-resource", sendProtectedResourceMeta);
  app.get("/.well-known/oauth-protected-resource/mcp", sendProtectedResourceMeta);

  // RFC 8414 Authorization Server Metadata
  app.get("/.well-known/oauth-authorization-server", async (req) => {
    const base = effectiveBaseUrl(req, cfg);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ["mcp:tools", "mcp:resources", "mcp:prompts"],
    };
  });

  // RFC 7591 Dynamic Client Registration (DCR)
  app.post("/oauth/register", async (req, reply) => {
    const clientIp = req.ip || req.socket?.remoteAddress || "unknown";
    const rate = dcrLimiter.check(clientIp);
    if (!rate.allowed) {
      reply.header("retry-after", String(rate.retryAfterSec));
      return reply.code(429).send({
        error: "too_many_requests",
        error_description: "客户端动态注册请求过于频繁，请稍后再试",
      });
    }

    const body = (req.body ?? {}) as {
      client_name?: string;
      client_uri?: string;
      redirect_uris?: unknown;
      grant_types?: unknown;
      response_types?: unknown;
      token_endpoint_auth_method?: string;
      software_id?: string;
    };

    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string")
      : [];
    if (
      redirectUris.length === 0 ||
      redirectUris.length > CIMD_MAX_REDIRECT_URIS ||
      !redirectUris.every(isValidOAuthRedirectUri)
    ) {
      return reply.code(400).send({
        error: "invalid_redirect_uri",
        error_description: "redirect_uris 必须非空，且仅允许 https:// 或本地回环 http://localhost / 127.0.0.1（禁含 # 片段）",
      });
    }

    if (body.client_uri !== undefined && body.client_uri !== null && body.client_uri !== "") {
      if (typeof body.client_uri !== "string" || !isSafeHttpUrl(body.client_uri)) {
        return reply.code(400).send({
          error: "invalid_client_metadata",
          error_description: "client_uri 必须是合法的 https:// 或 http:// URL（不含内嵌凭据）",
        });
      }
    }

    const authMethod = body.token_endpoint_auth_method ?? "none";
    if (authMethod !== "none" && authMethod !== "client_secret_post") {
      return reply.code(400).send({
        error: "invalid_client_metadata",
        error_description: "token_endpoint_auth_method 仅支持 none 或 client_secret_post",
      });
    }

    const clientId = `syno_cli_${ulid().toLowerCase()}`;
    const rawSecret =
      authMethod === "client_secret_post"
        ? `syno_csec_${randomBytes(24).toString("base64url")}`
        : null;
    const secretHash = rawSecret ? sha256Hex(rawSecret) : null;
    const clientName = (typeof body.client_name === "string" ? body.client_name : "外部 MCP 客户端")
      .trim()
      .slice(0, CIMD_MAX_CLIENT_NAME_LEN) || "外部 MCP 客户端";
    const allowedGrantSet = new Set(["authorization_code", "refresh_token"]);
    const rawGrants =
      Array.isArray(body.grant_types) && body.grant_types.length > 0
        ? body.grant_types.map(String).filter((g) => allowedGrantSet.has(g))
        : ["authorization_code", "refresh_token"];
    const grantTypes = rawGrants.includes("authorization_code")
      ? Array.from(new Set(rawGrants))
      : ["authorization_code", "refresh_token"];
    const responseTypes = ["code"];

    await pool.query(
      `insert into oauth_clients
        (client_id, client_secret_hash, client_name, client_uri, redirect_uris, grant_types, response_types, token_endpoint_auth_method, registration_kind, software_id)
       values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,'dcr',$9)`,
      [
        clientId,
        secretHash,
        clientName,
        body.client_uri ?? null,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        JSON.stringify(responseTypes),
        authMethod,
        body.software_id ?? null,
      ],
    );

    return reply.code(201).send({
      client_id: clientId,
      ...(rawSecret ? { client_secret: rawSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
    });
  });

  // 供同意页拉取当前登录人类的工作空间、空间列表与现有 Agent 列表
  app.get("/api/oauth/consent-context", async (req, reply) => {
    const auth = await resolve(req.headers.authorization, undefined, req.headers.cookie);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "请先使用人类账号令牌核验身份" } });
    }
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有人类成员可以批准安装外部 Agent" } });
    }

    const [spaces, agents, ws] = await withReadClient(pool, auth.principal.workspace_id, async (c) => {
      await assertAccess(c, auth.principal, "owner", { type: "workspace", id: auth.principal.workspace_id });
      const spaces = await c.query<{ id: string; name: string }>(
        "select id, name from spaces where workspace_id = $1 order by sort_key collate \"C\" asc",
        [auth.principal.workspace_id],
      );
      const agents = await c.query<{
        id: string;
        handle: string;
        display_name: string;
        trust_level: number;
      }>(
        `select id, handle, display_name, trust_level
           from principals
          where workspace_id = $1 and kind = 'agent' and status = 'active'
          order by created_at desc`,
        [auth.principal.workspace_id],
      );
      const ws = await c.query<{ name: string }>(
        "select name from workspaces where id = $1",
        [auth.principal.workspace_id],
      );
      return [spaces, agents, ws] as const;
    });

    return reply.send({
      human: {
        id: auth.principal.id,
        displayName: auth.principal.display_name,
        handle: auth.principal.handle,
      },
      workspace: {
        id: auth.principal.workspace_id,
        name: ws.rows[0]?.name ?? "工作空间",
      },
      spaces: spaces.rows,
      agents: agents.rows.map((a) => ({
        id: a.id,
        handle: a.handle,
        displayName: a.display_name,
        trustLevel: a.trust_level,
      })),
    });
  });

  // OAuth 2.1 授权端点（中文「安装并授权外部 Agent」同意页）
  app.get("/oauth/authorize", async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const clientId = q.client_id ?? "";
    const redirectUri = q.redirect_uri ?? "";
    const responseType = q.response_type ?? "";
    const codeChallenge = q.code_challenge ?? "";
    const codeChallengeMethod = q.code_challenge_method ?? "";
    const state = q.state ?? "";
    const scope = q.scope ?? "mcp:tools mcp:resources mcp:prompts";
    const base = effectiveBaseUrl(req, cfg);
    const resource = q.resource ?? `${base}/mcp`;

    if (!clientId || !redirectUri) {
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(renderOAuthErrorHtml("授权请求缺少 client_id 或 redirect_uri 参数"));
    }

    const client = await resolveOrRegisterCimdClient(pool, clientId, redirectUri, opts?.cimdDeps);
    if (!client) {
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(renderOAuthErrorHtml(`未注册或元数据校验未通过的 OAuth 客户端：${clientId}`));
    }

    const allowedRedirects = Array.isArray(client.redirect_uris) ? client.redirect_uris : [];
    if (!allowedRedirects.includes(redirectUri)) {
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(renderOAuthErrorHtml("redirect_uri 与客户端已校验白名单不匹配"));
    }
    if (!isValidOAuthRedirectUri(redirectUri)) {
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(renderOAuthErrorHtml("redirect_uri 不符合 OAuth 2.1 安全要求"));
    }

    if (responseType !== "code") {
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(renderOAuthErrorHtml("OAuth 2.1 仅支持 response_type=code"));
    }

    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(renderOAuthErrorHtml("OAuth 2.1 强制要求 PKCE code_challenge 与 code_challenge_method=S256"));
    }

    const validResources = new Set([...allowedMcpResources(req, cfg), ...allowedJarvisResources(req, cfg)]);
    if (!validResources.has(normalizeUrl(resource))) {
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(renderOAuthErrorHtml(`不受支持的受保护资源标识（resource）：${resource}`));
    }

    const html = renderConsentHtml({
      issuer: base,
      clientId: client.client_id,
      clientName: client.client_name,
      registrationKind: client.registration_kind,
      redirectUri,
      resource: normalizeUrl(resource),
      scope,
      state,
      codeChallenge,
      codeChallengeMethod: "S256",
    });

    return reply.code(200).type("text/html; charset=utf-8").send(html);
  });

  // 人类在同意页提交「批准安装并授权」或「拒绝接入」
  app.post("/oauth/authorize/decision", async (req, reply) => {
    const auth = await resolve(req.headers.authorization, undefined, req.headers.cookie);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的人类身份凭据" } });
    }
    if (auth.principal.kind !== "human") {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有人类成员可以审批 OAuth 安装请求" } });
    }

    const body = (req.body ?? {}) as {
      decision?: "approve" | "deny";
      clientId?: string;
      redirectUri?: string;
      resource?: string;
      scope?: string;
      state?: string;
      codeChallenge?: string;
      codeChallengeMethod?: string;
      installMode?: "create" | "existing";
      existingAgentId?: string;
      agentHandle?: string;
      agentDisplayName?: string;
      agentKind?: string;
      trustLevel?: number;
      presetRelation?: "viewer" | "commenter" | "editor";
      scopeMode?: "spaces" | "workspace";
      spaceIds?: string[];
      expiresInHours?: number | null;
    };

    const base = effectiveBaseUrl(req, cfg);
    const clientId = body.clientId ?? "";
    const redirectUri = body.redirectUri ?? "";
    const resource = normalizeUrl(body.resource ?? `${base}/mcp`);

    const client = await resolveOrRegisterCimdClient(pool, clientId, redirectUri, opts?.cimdDeps);
    if (!client) throw new AppError("bad_request", "无效的客户端标识或 CIMD 元数据校验未通过");
    const allowedRedirects = Array.isArray(client.redirect_uris) ? client.redirect_uris : [];
    if (!allowedRedirects.includes(redirectUri) || !isValidOAuthRedirectUri(redirectUri)) {
      throw new AppError("bad_request", "redirect_uri 与客户端已校验白名单不匹配");
    }

    if (body.decision === "deny") {
      await withWorkspaceClient(pool, auth.principal.workspace_id, async (c) => {
        const auditCtx: OpContext = {
          principal: auth.principal,
          credentialId: auth.credentialId,
          sessionId: null,
          pool,
          traceId: ulid(),
          audit: { audited: false },
        };
        await recordChange(c, auditCtx, {
          op: "oauth.authorize.deny",
          riskClass: 1,
          nodeId: null,
          payload: {
            clientId: client.client_id,
            clientName: client.client_name,
            redirectUri,
            resource,
          },
          inverse: null,
        });
      });
      const target = new URL(redirectUri);
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "用户拒绝了本次接入授权");
      if (body.state) target.searchParams.set("state", body.state);
      target.searchParams.set("iss", base);
      return reply.send({ redirectTo: target.toString() });
    }

    if (!body.codeChallenge || body.codeChallengeMethod !== "S256") {
      throw new AppError("bad_request", "缺少 PKCE S256 参数");
    }

    const validResources = new Set([...allowedMcpResources(req, cfg), ...allowedJarvisResources(req, cfg)]);
    if (!validResources.has(resource)) {
      throw new AppError("bad_request", "非法的目标 resource 参数");
    }

    const relation: Relation =
      body.presetRelation === "editor" || body.presetRelation === "commenter"
        ? body.presetRelation
        : "viewer";
    const expiresAt =
      body.expiresInHours && body.expiresInHours > 0
        ? new Date(Date.now() + body.expiresInHours * 3600_000)
        : null;

    const rawCode = `syno_oac_${randomBytes(32).toString("base64url")}`;
    const codeHash = sha256Hex(rawCode);

    if (body.scopeMode === "spaces" && (!Array.isArray(body.spaceIds) || body.spaceIds.length === 0)) {
      throw new AppError("bad_request", "请至少勾选一个有效空间");
    }

    const installedAgent = await withWorkspaceClient(pool, auth.principal.workspace_id, async (c) => {
      await assertAccess(c, auth.principal, "owner", {
        type: "workspace",
        id: auth.principal.workspace_id,
      });

      const ctx: OpContext = {
        principal: auth.principal,
        credentialId: auth.credentialId,
        sessionId: null,
        pool,
        traceId: ulid(),
        audit: { audited: false },
      };

      let agentId: string;
      let agentHandle: string;
      let agentDisplayName: string;

      if (body.installMode === "existing" && body.existingAgentId) {
        const existing = await c.query<{ id: string; handle: string; display_name: string }>(
          `select id, handle, display_name from principals
            where id = $1 and workspace_id = $2 and kind = 'agent' and status = 'active' for update`,
          [body.existingAgentId, auth.principal.workspace_id],
        );
        if (!existing.rows[0]) throw new AppError("not_found", "所选 Agent 不存在或已停用");
        agentId = existing.rows[0].id;
        agentHandle = existing.rows[0].handle;
        agentDisplayName = existing.rows[0].display_name;
      } else {
        const baseHandle = (body.agentHandle ?? "mcp-agent")
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 30) || "mcp-agent";

        let candidate = baseHandle.length >= 2 ? baseHandle : `ag-${baseHandle}`;
        const clash = await c.query<{ id: string }>(
          "select id from principals where workspace_id = $1 and handle = $2",
          [auth.principal.workspace_id, candidate],
        );
        if (clash.rows[0]) {
          candidate = `${candidate.slice(0, 32)}-${ulid().slice(-5).toLowerCase()}`;
        }

        agentId = ulid();
        agentHandle = candidate;
        agentDisplayName = (body.agentDisplayName ?? client.client_name).trim().slice(0, 80) || client.client_name;
        const trust = Math.max(0, Math.min(3, Math.trunc(body.trustLevel ?? 0)));

        await c.query(
          `insert into principals
             (id, workspace_id, kind, handle, display_name, owner_id, agent_kind, trust_level, status)
           values ($1,$2,'agent',$3,$4,$5,$6,$7,'active')`,
          [
            agentId,
            auth.principal.workspace_id,
            agentHandle,
            agentDisplayName,
            auth.principal.id,
            body.agentKind ?? "mcp-oauth",
            trust,
          ],
        );
      }

      // 授予最小权限（指定空间或整工作空间，附可选过期时间）
      const grantObjects: string[] = [];
      if (body.scopeMode === "spaces") {
        const validSpaces = await c.query<{ id: string }>(
          "select id from spaces where workspace_id = $1 and id = any($2::text[])",
          [auth.principal.workspace_id, body.spaceIds],
        );
        if (validSpaces.rows.length !== new Set(body.spaceIds).size) {
          throw new AppError("bad_request", "请至少勾选一个有效空间");
        }
        for (const sp of validSpaces.rows) {
          grantObjects.push(`space:${sp.id}`);
        }
      } else {
        grantObjects.push(`workspace:${auth.principal.workspace_id}`);
      }

      if (body.installMode === "existing" && body.existingAgentId) {
        await c.query("delete from grants where workspace_id = $1 and subject = $2",
          [auth.principal.workspace_id, `principal:${agentId}`]);
      }
      for (const obj of grantObjects) {
        await c.query(
          `insert into grants (id, workspace_id, subject, relation, object, expires_at, granted_by)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [
            ulid(),
            auth.principal.workspace_id,
            `principal:${agentId}`,
            relation,
            obj,
            expiresAt ? expiresAt.toISOString() : null,
            auth.principal.id,
          ],
        );
      }


      await c.query(
        `insert into oauth_authorization_codes
          (code_hash, client_id, workspace_id, principal_id, authorized_by, redirect_uri, resource, scope, code_challenge, code_challenge_method, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'S256', now() + ($10 || ' seconds')::interval)`,
        [
          codeHash,
          client.client_id,
          auth.principal.workspace_id,
          agentId,
          auth.principal.id,
          redirectUri,
          resource,
          body.scope ?? "mcp:tools mcp:resources mcp:prompts",
          body.codeChallenge,
          String(AUTH_CODE_TTL_SEC),
        ],
      );

      await recordChange(c, ctx, {
        op: "oauth.authorize",
        riskClass: 2,
        nodeId: null,
        payload: {
          clientId: client.client_id,
          clientName: client.client_name,
          agentId,
          agentHandle,
          relation,
          objects: grantObjects,
          resource,
          expiresAt: expiresAt?.toISOString() ?? null,
        },
        inverse: null,
      });

      return { id: agentId, handle: agentHandle, displayName: agentDisplayName };
    });

    const target = new URL(redirectUri);
    target.searchParams.set("code", rawCode);
    if (body.state) target.searchParams.set("state", body.state);
    target.searchParams.set("iss", base);

    return reply.send({
      redirectTo: target.toString(),
      agent: installedAgent,
    });
  });

  // OAuth 2.1 令牌端点（authorization_code + PKCE S256 & refresh_token 轮换）
  app.post("/oauth/token", async (req, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("pragma", "no-cache");

    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const grantType = body.grant_type ?? "";
    const clientId = body.client_id ?? "";
    const clientSecret = body.client_secret;

    if (!clientId) {
      return reply.code(400).send({
        error: "invalid_request",
        error_description: "client_id 必填",
      });
    }

    const clientRes = await pool.query<ClientRow>(
      "select * from oauth_clients where client_id = $1",
      [clientId],
    );
    const client = clientRes.rows[0];
    if (!client) {
      return reply.code(401).send({
        error: "invalid_client",
        error_description: "客户端不存在",
      });
    }

    if (client.token_endpoint_auth_method === "client_secret_post") {
      const expectedBuf = client.client_secret_hash
        ? Buffer.from(client.client_secret_hash, "utf8")
        : null;
      const actualBuf = clientSecret ? Buffer.from(sha256Hex(clientSecret), "utf8") : null;
      if (
        !expectedBuf ||
        !actualBuf ||
        expectedBuf.length !== actualBuf.length ||
        !timingSafeEqual(actualBuf, expectedBuf)
      ) {
        return reply.code(401).send({
          error: "invalid_client",
          error_description: "client_secret 校验失败",
        });
      }
    }

    if (grantType === "authorization_code") {
      const code = body.code ?? "";
      const redirectUri = body.redirect_uri ?? "";
      const codeVerifier = body.code_verifier ?? "";
      const requestedResource = body.resource ? normalizeUrl(body.resource) : "";

      if (!code || !redirectUri || !codeVerifier) {
        return reply.code(400).send({
          error: "invalid_request",
          error_description: "authorization_code 换取令牌必须提供 code、redirect_uri 与 PKCE code_verifier",
        });
      }

      const codeHash = sha256Hex(code);
      const codeRes = await withSystemClient(pool, (c) => c.query<{
        code_hash: string;
        client_id: string;
        workspace_id: string;
        principal_id: string;
        authorized_by: string;
        redirect_uri: string;
        resource: string;
        scope: string;
        code_challenge: string;
        expires_at: Date;
        consumed_at: Date | null;
        issued_credential_id: string | null;
      }>(
        "select * from oauth_authorization_codes where code_hash = $1",
        [codeHash],
      ));
      const authCode = codeRes.rows[0];
      if (!authCode) {
        return reply.code(400).send({
          error: "invalid_grant",
          error_description: "授权码不存在或已失效",
        });
      }

      // OAuth 2.1：单次授权码被二次重放时，立即吊销先前签发的关联令牌并写入审计链！
      if (authCode.consumed_at) {
        if (authCode.issued_credential_id) {
          await withSystemClient(pool, async (c) => {
            await c.query("update credentials set revoked_at = now() where id = $1", [
              authCode.issued_credential_id,
            ]);
            await c.query("update oauth_tokens set revoked_at = now() where credential_id = $1", [
              authCode.issued_credential_id,
            ]);
            await recordOAuthAuditForPrincipal(
              c,
              pool,
              authCode.principal_id,
              authCode.issued_credential_id,
              {
                op: "oauth.token.replay_revoked",
                riskClass: 3,
                payload: {
                  clientId: client.client_id,
                  credentialId: authCode.issued_credential_id,
                  resource: authCode.resource,
                },
              },
            );
          });
          invalidateAuthCache(authCode.issued_credential_id);
        }
        return reply.code(400).send({
          error: "invalid_grant",
          error_description: "授权码已被使用；检测到重放，关联令牌已立即吊销",
        });
      }

      if (authCode.expires_at <= new Date()) {
        return reply.code(400).send({
          error: "invalid_grant",
          error_description: "授权码已过期",
        });
      }

      if (authCode.client_id !== client.client_id || authCode.redirect_uri !== redirectUri) {
        return reply.code(400).send({
          error: "invalid_grant",
          error_description: "client_id 或 redirect_uri 与授权码签发时不匹配",
        });
      }

      if (requestedResource && requestedResource !== normalizeUrl(authCode.resource)) {
        return reply.code(400).send({
          error: "invalid_target",
          error_description: `请求的 resource（${requestedResource}）与授权码绑定的资源（${authCode.resource}）不一致`,
        });
      }

      if (!verifyPkceS256(codeVerifier, authCode.code_challenge)) {
        return reply.code(400).send({
          error: "invalid_grant",
          error_description: "PKCE S256 code_verifier 校验不通过",
        });
      }

      const access = mintToken(OAUTH_ACCESS_PREFIX);
      const refresh = mintToken(OAUTH_REFRESH_PREFIX);
      const credId = ulid();
      const accessExpiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_SEC * 1000);
      const refreshExpiresAt = new Date(Date.now() + DEFAULT_REFRESH_DAYS * 86400_000);

      const claimed = await withSystemClient(pool, async (c) => {
        const mark = await c.query<{ code_hash: string }>(
          `update oauth_authorization_codes
              set consumed_at = now()
            where code_hash = $1 and consumed_at is null
            returning code_hash`,
          [codeHash],
        );
        if (!mark.rows[0]) return false;

        await c.query(
          `insert into credentials (id, principal_id, kind, label, token_hash, expires_at)
           values ($1,$2,'oauth',$3,$4,$5)`,
          [
            credId,
            authCode.principal_id,
            `OAuth 2.1 · ${client.client_name}`,
            access.hash,
            accessExpiresAt.toISOString(),
          ],
        );

        await c.query(
          `insert into oauth_tokens
            (credential_id, client_id, workspace_id, principal_id, authorized_by, resource, scope, refresh_token_hash, refresh_expires_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            credId,
            client.client_id,
            authCode.workspace_id,
            authCode.principal_id,
            authCode.authorized_by,
            authCode.resource,
            authCode.scope,
            refresh.hash,
            refreshExpiresAt.toISOString(),
          ],
        );

        await c.query(
          "update oauth_authorization_codes set issued_credential_id = $2 where code_hash = $1",
          [codeHash, credId],
        );

        await recordOAuthAuditForPrincipal(c, pool, authCode.principal_id, credId, {
          op: "oauth.token.issue",
          riskClass: 1,
          payload: {
            clientId: client.client_id,
            credentialId: credId,
            authorizedBy: authCode.authorized_by,
            resource: authCode.resource,
            scope: authCode.scope,
          },
        });
        return true;
      });

      if (!claimed) {
        return reply.code(400).send({
          error: "invalid_grant",
          error_description: "授权码已被并发消费",
        });
      }

      return reply.send({
        access_token: access.token,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: refresh.token,
        scope: authCode.scope,
        resource: authCode.resource,
      });
    }

    if (grantType === "refresh_token") {
      const rawRefresh = body.refresh_token ?? "";
      const requestedResource = body.resource ? normalizeUrl(body.resource) : "";
      if (!rawRefresh.startsWith(OAUTH_REFRESH_PREFIX)) {
        return reply.code(400).send({
          error: "invalid_grant",
          error_description: "无效的 refresh_token",
        });
      }

      const refreshHash = sha256Hex(rawRefresh);
      const rotated = await withSystemClient(pool, async (c) => {
        const curRes = await c.query<{
          credential_id: string;
          client_id: string;
          workspace_id: string;
          principal_id: string;
          authorized_by: string;
          resource: string;
          scope: string;
          refresh_expires_at: Date | null;
          revoked_at: Date | null;
        }>(
          `select * from oauth_tokens where refresh_token_hash = $1 for update`,
          [refreshHash],
        );
        const cur = curRes.rows[0];
        if (!cur || cur.revoked_at || (cur.refresh_expires_at && cur.refresh_expires_at <= new Date())) {
          return { error: "invalid_grant", desc: "refresh_token 已失效或已轮换" } as const;
        }
        if (cur.client_id !== client.client_id) {
          return { error: "invalid_grant", desc: "client_id 不匹配" } as const;
        }
        if (requestedResource && requestedResource !== normalizeUrl(cur.resource)) {
          return { error: "invalid_target", desc: "resource 与原授权不一致" } as const;
        }

        // 轮换：立即吊销旧凭据并签发新短时效令牌对
        await c.query("update credentials set revoked_at = now() where id = $1", [cur.credential_id]);
        await c.query("update oauth_tokens set revoked_at = now() where credential_id = $1", [
          cur.credential_id,
        ]);

        const nextAccess = mintToken(OAUTH_ACCESS_PREFIX);
        const nextRefresh = mintToken(OAUTH_REFRESH_PREFIX);
        const nextCredId = ulid();
        const accessExpiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_SEC * 1000);
        const refreshExpiresAt = new Date(Date.now() + DEFAULT_REFRESH_DAYS * 86400_000);

        await c.query(
          `insert into credentials (id, principal_id, kind, label, token_hash, expires_at)
           values ($1,$2,'oauth',$3,$4,$5)`,
          [
            nextCredId,
            cur.principal_id,
            `OAuth 2.1 · ${client.client_name}`,
            nextAccess.hash,
            accessExpiresAt.toISOString(),
          ],
        );
        await c.query(
          `insert into oauth_tokens
            (credential_id, client_id, workspace_id, principal_id, authorized_by, resource, scope, refresh_token_hash, refresh_expires_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            nextCredId,
            cur.client_id,
            cur.workspace_id,
            cur.principal_id,
            cur.authorized_by,
            cur.resource,
            cur.scope,
            nextRefresh.hash,
            refreshExpiresAt.toISOString(),
          ],
        );

        await recordOAuthAuditForPrincipal(c, pool, cur.principal_id, nextCredId, {
          op: "oauth.token.refresh",
          riskClass: 1,
          payload: {
            clientId: cur.client_id,
            previousCredentialId: cur.credential_id,
            credentialId: nextCredId,
            resource: cur.resource,
            scope: cur.scope,
          },
        });

        return {
          ok: true,
          previousCredentialId: cur.credential_id,
          accessToken: nextAccess.token,
          refreshToken: nextRefresh.token,
          scope: cur.scope,
          resource: cur.resource,
        } as const;
      });

      if ("error" in rotated) {
        return reply.code(400).send({
          error: rotated.error,
          error_description: rotated.desc,
        });
      }

      invalidateAuthCache(rotated.previousCredentialId);
      return reply.send({
        access_token: rotated.accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: rotated.refreshToken,
        scope: rotated.scope,
        resource: rotated.resource,
      });
    }

    return reply.code(400).send({
      error: "unsupported_grant_type",
      error_description: "仅支持 authorization_code 与 refresh_token",
    });
  });

  // RFC 7009 令牌吊销端点（事务性吊销并写入工作空间审计哈希链）
  app.post("/oauth/revoke", async (req, reply) => {
    const body = (req.body ?? {}) as { token?: string };
    const token = (body.token ?? "").trim();
    if (token) {
      const callerAuth = await resolve(req.headers.authorization, undefined, req.headers.cookie);
      const hash = sha256Hex(token);
      let revokedCredId: string | null = null;
      await withSystemClient(pool, async (c) => {
        let revoked: {
          credentialId: string;
          principalId: string;
          workspaceId: string | null;
          clientId: string | null;
          resource: string | null;
          tokenType: "access_token" | "refresh_token";
        } | null = null;

        if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
          const cred = await c.query<{ id: string; principal_id: string }>(
            "update credentials set revoked_at = now() where token_hash = $1 and revoked_at is null returning id, principal_id",
            [hash],
          );
          if (cred.rows[0]) {
            const ot = await c.query<{
              client_id: string;
              workspace_id: string;
              resource: string;
            }>(
              "update oauth_tokens set revoked_at = now() where credential_id = $1 returning client_id, workspace_id, resource",
              [cred.rows[0].id],
            );
            revoked = {
              credentialId: cred.rows[0].id,
              principalId: cred.rows[0].principal_id,
              workspaceId: ot.rows[0]?.workspace_id ?? null,
              clientId: ot.rows[0]?.client_id ?? null,
              resource: ot.rows[0]?.resource ?? null,
              tokenType: "access_token",
            };
          }
        } else if (token.startsWith(OAUTH_REFRESH_PREFIX)) {
          const ot = await c.query<{
            credential_id: string;
            client_id: string;
            workspace_id: string;
            principal_id: string;
            resource: string;
          }>(
            `update oauth_tokens set revoked_at = now()
              where refresh_token_hash = $1 and revoked_at is null
              returning credential_id, client_id, workspace_id, principal_id, resource`,
            [hash],
          );
          if (ot.rows[0]) {
            await c.query("update credentials set revoked_at = now() where id = $1", [
              ot.rows[0].credential_id,
            ]);
            revoked = {
              credentialId: ot.rows[0].credential_id,
              principalId: ot.rows[0].principal_id,
              workspaceId: ot.rows[0].workspace_id,
              clientId: ot.rows[0].client_id,
              resource: ot.rows[0].resource,
              tokenType: "refresh_token",
            };
          }
        }

        if (revoked) {
          revokedCredId = revoked.credentialId;
          const pRes = await c.query<PrincipalRow>(
            "select * from principals where id = $1",
            [revoked.principalId],
          );
          const targetPrincipal = pRes.rows[0];
          if (targetPrincipal) {
            const wsId = revoked.workspaceId ?? targetPrincipal.workspace_id;
            const sameWorkspaceCaller =
              callerAuth && callerAuth.principal.workspace_id === wsId ? callerAuth : null;
            const auditCtx: OpContext = {
              principal: sameWorkspaceCaller ? sameWorkspaceCaller.principal : targetPrincipal,
              credentialId: sameWorkspaceCaller
                ? sameWorkspaceCaller.credentialId
                : revoked.credentialId,
              sessionId: null,
              pool,
              traceId: ulid(),
              audit: { audited: false },
            };
            await recordChange(c, auditCtx, {
              op: "oauth.revoke",
              riskClass: 2,
              nodeId: null,
              payload: {
                credentialId: revoked.credentialId,
                clientId: revoked.clientId,
                targetPrincipalId: revoked.principalId,
                tokenType: revoked.tokenType,
                resource: revoked.resource,
              },
              inverse: null,
            });
          }
        }
      });
      invalidateAuthCache(hash);
      if (revokedCredId) {
        invalidateAuthCache(revokedCredId);
      }
    }
    return reply.code(200).send({ ok: true });
  });

  // 内置「安装即授权」本地演练回调页：自动用 sessionStorage 里的 PKCE code_verifier 调 /oauth/token 并用签发的短时效令牌验证 /mcp
  app.get("/oauth/callback/demo", async (_req, reply) => {
    return reply.code(200).type("text/html; charset=utf-8").send(renderDemoCallbackHtml());
  });
}

const SHARED_OAUTH_STYLES = `
  :root {
    --paper: #ffffff;
    --surface: #ffffff;
    --surface-sunk: #f9f8f7;
    --hover: rgba(33,27,23,0.05);
    --hairline: #e6e5e3;
    --ink: #2c2c2b;
    --ink-2: #75726e;
    --ink-3: #75726f;
    --agent: #0F7A6C;
    --agent-wash: #E8F2EF;
    --agent-ink: #0B5A50;
    --danger: #B3261E;
    --danger-bg: rgba(206,24,0,0.12);
    --ok-bg: rgba(0,96,38,0.14);
    --ok-ink: #2a533c;
    --font-ui: "Inter", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", system-ui, sans-serif;
    --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
  }
  :root[data-theme="dark"] {
    --paper: #191919;
    --surface: #202020;
    --surface-sunk: #262624;
    --hover: rgba(255,255,255,0.055);
    --hairline: #383836;
    --ink: #f0efed;
    --ink-2: #ada9a3;
    --ink-3: #898782;
    --agent: #5FC7B6;
    --agent-wash: #1A3430;
    --agent-ink: #7FD9CA;
    --danger: #E57373;
    --danger-bg: rgba(206,24,0,0.22);
    --ok-bg: rgba(102,187,106,0.18);
    --ok-ink: #81C784;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: var(--surface-sunk);
    color: var(--ink);
    font-family: var(--font-ui);
    font-size: 13px;
    line-height: 1.55;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
  }
  .card {
    width: 100%;
    max-width: 560px;
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: 10px;
    padding: 24px;
    box-shadow: 0 12px 28px -8px rgba(0,0,0,0.08);
  }
  .brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 14px;
  }
  .brandName {
    font-weight: 600;
    font-size: 13px;
    color: var(--ink-2);
  }
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 500;
    background: var(--agent-wash);
    color: var(--agent-ink);
  }
  h1 {
    margin: 0 0 6px;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .sub {
    margin: 0 0 18px;
    color: var(--ink-2);
    font-size: 13px;
  }
  .metaBox {
    background: var(--surface-sunk);
    border: 1px solid var(--hairline);
    border-radius: 6px;
    padding: 10px 12px;
    margin-bottom: 16px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
  }
  .metaRow {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 11.5px;
    word-break: break-all;
  }
  .field {
    margin-bottom: 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  label.fieldLabel {
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
  }
  input[type="text"], input[type="password"] {
    width: 100%;
    padding: 8px 10px;
    font-size: 13px;
    border: 1px solid var(--hairline);
    border-radius: 6px;
    background: var(--surface);
    color: var(--ink);
    outline: none;
  }
  input:focus { border-color: var(--agent); }
  .segRow {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 6px;
  }
  .segBtn {
    padding: 8px 10px;
    border: 1px solid var(--hairline);
    border-radius: 6px;
    background: var(--surface);
    color: var(--ink);
    font-size: 12px;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
  }
  .segBtn[data-active="true"] {
    border-color: var(--agent);
    background: var(--agent-wash);
    color: var(--agent-ink);
  }
  .segDesc {
    display: block;
    font-size: 11px;
    font-weight: 400;
    color: var(--ink-2);
    margin-top: 2px;
  }
  .spaceList {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px;
    border: 1px solid var(--hairline);
    border-radius: 6px;
    background: var(--surface-sunk);
  }
  .spaceChip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--hairline);
    background: var(--surface);
    font-size: 12px;
    cursor: pointer;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 18px;
    padding-top: 14px;
    border-top: 1px solid var(--hairline);
  }
  .btn {
    padding: 8px 16px;
    border-radius: 6px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    border: 1px solid var(--hairline);
    background: var(--surface);
    color: var(--ink);
  }
  .btnPrimary {
    background: var(--agent);
    border-color: var(--agent);
    color: #ffffff;
  }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .alertErr {
    padding: 8px 12px;
    border-radius: 6px;
    background: var(--danger-bg);
    color: var(--danger);
    font-size: 12px;
    margin-bottom: 12px;
  }
  .alertOk {
    padding: 10px 12px;
    border-radius: 6px;
    background: var(--ok-bg);
    color: var(--ok-ink);
    font-size: 12px;
    margin-bottom: 12px;
  }
  pre {
    margin: 8px 0 0;
    padding: 10px;
    border-radius: 6px;
    background: var(--surface-sunk);
    border: 1px solid var(--hairline);
    font-family: var(--font-mono);
    font-size: 11px;
    overflow-x: auto;
  }
`;

function renderOAuthErrorHtml(message: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权请求无效 · 同知 Syno</title>
  <style>${SHARED_OAUTH_STYLES}</style>
</head>
<body>
  <main class="card" role="main">
    <div class="brand">
      <span class="brandName">同知 Syno · OAuth 2.1 守卫</span>
      <span class="badge">请求已拦截</span>
    </div>
    <h1>无法发起安装授权</h1>
    <p class="sub">当前外部客户端的授权请求未通过 OAuth 2.1 安全校验：</p>
    <div class="alertErr">${escapeHtml(message)}</div>
  </main>
</body>
</html>`;
}

function renderConsentHtml(params: {
  issuer: string;
  clientId: string;
  clientName: string;
  registrationKind: string;
  redirectUri: string;
  resource: string;
  scope: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
}): string {
  const safeJson = JSON.stringify(params).replace(/</g, "\\u003c");
  const regLabel =
    params.registrationKind === "cimd"
      ? "CIMD 元数据客户端"
      : params.registrationKind === "dcr"
        ? "DCR 动态注册客户端"
        : "已注册客户端";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>安装并授权外部 Agent · 同知 Syno</title>
  <script>
    (function(){
      try {
        var pref = localStorage.getItem('syno-theme');
        if (pref === 'dark' || (pref !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
          document.documentElement.setAttribute('data-theme', 'dark');
        }
      } catch (e) {}
    })();
  </script>
  <style>${SHARED_OAUTH_STYLES}</style>
</head>
<body>
  <main class="card" role="main" aria-label="OAuth 2.1 安装即授权">
    <div class="brand">
      <span class="brandName">同知 Syno · MCP 远程接入</span>
      <span class="badge">OAuth 2.1 · PKCE S256</span>
    </div>
    <h1>安装并授权「${escapeHtml(params.clientName)}」</h1>
    <p class="sub">外部 Runtime 请求接入您的工作空间。批准后将为其安装或绑定专属 Agent 主体，并签发 15 分钟短时效受限令牌。</p>

    <div class="metaBox">
      <div class="metaRow"><span>客户端注册方式</span><span>${escapeHtml(regLabel)}</span></div>
      <div class="metaRow"><span>受保护资源</span><span class="mono">${escapeHtml(params.resource)}</span></div>
      <div class="metaRow"><span>回调地址</span><span class="mono">${escapeHtml(params.redirectUri)}</span></div>
    </div>

    <div id="err-box" class="alertErr" style="display:none"></div>

    <section id="login-step" style="display:none">
      <div class="field">
        <label class="fieldLabel" for="pat-input">核验您的人类管理员令牌</label>
        <input id="pat-input" type="password" placeholder="粘贴 syno_pat_... 访问令牌" />
      </div>
      <div class="actions">
        <button type="button" class="btn btnPrimary" id="verify-btn">核验身份并继续</button>
      </div>
    </section>

    <form id="consent-form" style="display:none">
      <div class="metaBox" id="who-box"></div>

      <div class="field">
        <label class="fieldLabel">Agent 主体安装方式</label>
        <div class="segRow" id="mode-group">
          <button type="button" class="segBtn" data-mode="create" data-active="true">
            新建专属 Agent
            <span class="segDesc">为此 Runtime 独立建档与审计</span>
          </button>
          <button type="button" class="segBtn" data-mode="existing" data-active="false">
            绑定已有 Agent
            <span class="segDesc">复用现有 Agent 身份与信任度</span>
          </button>
        </div>
      </div>

      <div id="create-fields">
        <div class="field">
          <label class="fieldLabel" for="agent-name">Agent 显示名称</label>
          <input id="agent-name" type="text" value="${escapeHtml(params.clientName)}" />
        </div>
        <div class="field">
          <label class="fieldLabel" for="agent-handle">Agent 标识</label>
          <input id="agent-handle" type="text" value="mcp-runtime" />
        </div>
      </div>

      <div id="existing-fields" style="display:none">
        <div class="field">
          <label class="fieldLabel">选择要绑定的现有 Agent</label>
          <div class="segRow" id="agent-list"></div>
        </div>
      </div>

      <div class="field">
        <label class="fieldLabel">默认权限预设（遵循最小权限原则）</label>
        <div class="segRow" id="rel-group">
          <button type="button" class="segBtn" data-rel="viewer" data-active="true">
            仅查看（推荐）
            <span class="segDesc">可读文档与检索，禁止写入</span>
          </button>
          <button type="button" class="segBtn" data-rel="commenter" data-active="false">
            可提建议
            <span class="segDesc">允许补充讨论与评论</span>
          </button>
          <button type="button" class="segBtn" data-rel="editor" data-active="false">
            可编辑（受控）
            <span class="segDesc">低风险直写，高风险自动转提案</span>
          </button>
        </div>
      </div>

      <div class="field">
        <label class="fieldLabel">授权资源范围</label>
        <div class="segRow" id="scope-group">
          <button type="button" class="segBtn" data-scope="spaces" data-active="true">
            仅勾选空间
            <span class="segDesc">未勾选空间完全隔离不可见</span>
          </button>
          <button type="button" class="segBtn" data-scope="workspace" data-active="false">
            整个工作空间
            <span class="segDesc">继承工作空间下全部空间</span>
          </button>
        </div>
        <div class="spaceList" id="space-list"></div>
      </div>

      <div class="field">
        <label class="fieldLabel">授权有效期限</label>
        <div class="segRow" id="ttl-group">
          <button type="button" class="segBtn" data-ttl="24" data-active="false">24 小时</button>
          <button type="button" class="segBtn" data-ttl="168" data-active="true">7 天</button>
          <button type="button" class="segBtn" data-ttl="720" data-active="false">30 天</button>
          <button type="button" class="segBtn" data-ttl="0" data-active="false">长期有效</button>
        </div>
      </div>

      <div class="actions">
        <button type="button" class="btn" id="deny-btn">拒绝接入</button>
        <button type="submit" class="btn btnPrimary" id="approve-btn">批准安装并授权</button>
      </div>
    </form>
  </main>

  <script>
    const OAUTH_PARAMS = ${safeJson};
    let humanToken = sessionStorage.getItem('syno_token') || '';
    let installMode = 'create';
    let selectedAgentId = '';
    let presetRelation = 'viewer';
    let scopeMode = 'spaces';
    let expiresInHours = 168;
    let selectedSpaces = new Set();

    const errBox = document.getElementById('err-box');
    const loginStep = document.getElementById('login-step');
    const consentForm = document.getElementById('consent-form');

    function showError(msg) {
      errBox.textContent = msg;
      errBox.style.display = msg ? 'block' : 'none';
    }

    async function loadContext(tok) {
      showError('');
      const res = await fetch('/api/oauth/consent-context', {
        headers: { authorization: 'Bearer ' + tok }
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error((data.error && data.error.message) || '身份核验失败');
      }
      humanToken = tok;
      sessionStorage.setItem('syno_token', tok);
      loginStep.style.display = 'none';
      consentForm.style.display = 'block';

      const whoBox = document.getElementById('who-box');
      whoBox.textContent = '';
      const addMetaRow = (label, value) => {
        const row = document.createElement('div');
        row.className = 'metaRow';
        const k = document.createElement('span');
        k.textContent = label;
        const v = document.createElement('span');
        v.textContent = value;
        row.appendChild(k);
        row.appendChild(v);
        whoBox.appendChild(row);
      };
      addMetaRow('批准人', String(data.human.displayName || '') + ' (@' + String(data.human.handle || '') + ')');
      addMetaRow('目标工作空间', String(data.workspace.name || ''));

      const spaceList = document.getElementById('space-list');
      spaceList.innerHTML = '';
      selectedSpaces = new Set(data.spaces.slice(0, 1).map(s => s.id));
      data.spaces.forEach((sp) => {
        const lbl = document.createElement('label');
        lbl.className = 'spaceChip';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = selectedSpaces.has(sp.id);
        cb.onchange = () => {
          if (cb.checked) selectedSpaces.add(sp.id);
          else selectedSpaces.delete(sp.id);
        };
        const span = document.createElement('span');
        span.textContent = sp.name;
        lbl.appendChild(cb);
        lbl.appendChild(span);
        spaceList.appendChild(lbl);
      });

      const agentList = document.getElementById('agent-list');
      agentList.innerHTML = '';
      if (data.agents.length > 0) {
        selectedAgentId = data.agents[0].id;
        data.agents.forEach((ag, idx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'segBtn';
          btn.dataset.active = String(idx === 0);
          btn.textContent = ag.displayName + ' (@' + ag.handle + ')';
          btn.onclick = () => {
            selectedAgentId = ag.id;
            Array.from(agentList.children).forEach(c => c.dataset.active = 'false');
            btn.dataset.active = 'true';
          };
          agentList.appendChild(btn);
        });
      } else {
        agentList.innerHTML = '<span style="color:var(--ink-3);font-size:12px">暂无已有 Agent，请使用「新建专属 Agent」</span>';
      }
    }

    document.getElementById('verify-btn').onclick = async () => {
      const val = document.getElementById('pat-input').value.trim();
      if (!val) return showError('请输入您的访问令牌');
      try {
        await loadContext(val);
      } catch (e) {
        showError(e.message || '核验失败');
      }
    };

    document.querySelectorAll('#mode-group .segBtn').forEach(btn => {
      btn.onclick = () => {
        installMode = btn.dataset.mode;
        document.querySelectorAll('#mode-group .segBtn').forEach(b => b.dataset.active = String(b === btn));
        document.getElementById('create-fields').style.display = installMode === 'create' ? 'block' : 'none';
        document.getElementById('existing-fields').style.display = installMode === 'existing' ? 'block' : 'none';
      };
    });

    document.querySelectorAll('#rel-group .segBtn').forEach(btn => {
      btn.onclick = () => {
        presetRelation = btn.dataset.rel;
        document.querySelectorAll('#rel-group .segBtn').forEach(b => b.dataset.active = String(b === btn));
      };
    });

    document.querySelectorAll('#scope-group .segBtn').forEach(btn => {
      btn.onclick = () => {
        scopeMode = btn.dataset.scope;
        document.querySelectorAll('#scope-group .segBtn').forEach(b => b.dataset.active = String(b === btn));
        document.getElementById('space-list').style.display = scopeMode === 'spaces' ? 'flex' : 'none';
      };
    });

    document.querySelectorAll('#ttl-group .segBtn').forEach(btn => {
      btn.onclick = () => {
        expiresInHours = Number(btn.dataset.ttl);
        document.querySelectorAll('#ttl-group .segBtn').forEach(b => b.dataset.active = String(b === btn));
      };
    });

    async function sendDecision(decision) {
      showError('');
      const approveBtn = document.getElementById('approve-btn');
      const denyBtn = document.getElementById('deny-btn');
      approveBtn.disabled = true;
      denyBtn.disabled = true;
      try {
        const res = await fetch('/oauth/authorize/decision', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + humanToken
          },
          body: JSON.stringify({
            decision,
            clientId: OAUTH_PARAMS.clientId,
            redirectUri: OAUTH_PARAMS.redirectUri,
            resource: OAUTH_PARAMS.resource,
            scope: OAUTH_PARAMS.scope,
            state: OAUTH_PARAMS.state,
            codeChallenge: OAUTH_PARAMS.codeChallenge,
            codeChallengeMethod: OAUTH_PARAMS.codeChallengeMethod,
            installMode,
            existingAgentId: selectedAgentId,
            agentHandle: document.getElementById('agent-handle').value.trim(),
            agentDisplayName: document.getElementById('agent-name').value.trim(),
            presetRelation,
            scopeMode,
            spaceIds: Array.from(selectedSpaces),
            expiresInHours: expiresInHours > 0 ? expiresInHours : null
          })
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error((data.error && data.error.message) || '提交授权失败');
        }
        window.location.assign(data.redirectTo);
      } catch (e) {
        showError(e.message || '提交授权失败');
        approveBtn.disabled = false;
        denyBtn.disabled = false;
      }
    }

    consentForm.onsubmit = (e) => {
      e.preventDefault();
      sendDecision('approve');
    };
    document.getElementById('deny-btn').onclick = () => sendDecision('deny');

    if (humanToken) {
      loadContext(humanToken).catch(() => {
        loginStep.style.display = 'block';
      });
    } else {
      loginStep.style.display = 'block';
    }
  </script>
</body>
</html>`;
}

function renderDemoCallbackHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MCP 安装授权完成 · 同知 Syno</title>
  <script>
    (function(){
      try {
        var pref = localStorage.getItem('syno-theme');
        if (pref === 'dark' || (pref !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
          document.documentElement.setAttribute('data-theme', 'dark');
        }
      } catch (e) {}
    })();
  </script>
  <style>${SHARED_OAUTH_STYLES}</style>
</head>
<body>
  <main class="card" role="main" aria-label="OAuth 2.1 令牌签发结果">
    <div class="brand">
      <span class="brandName">同知 Syno · MCP 远程接入</span>
      <span class="badge">PKCE S256 换票验证</span>
    </div>
    <h1 id="cb-title">正在完成 PKCE 令牌交换…</h1>
    <p class="sub" id="cb-sub">正在使用单次授权码与本地保存的 code_verifier 换取 15 分钟短时效 MCP 访问令牌。</p>
    <div id="cb-status"></div>
    <div id="cb-detail"></div>
    <div class="actions">
      <a href="/" class="btn btnPrimary" style="text-decoration:none">返回同知工作台查看已安装 Agent</a>
    </div>
  </main>
  <script>
    (async function(){
      const qs = new URLSearchParams(window.location.search);
      const err = qs.get('error');
      const code = qs.get('code');
      const iss = qs.get('iss');
      const statusEl = document.getElementById('cb-status');
      const detailEl = document.getElementById('cb-detail');

      function setAlert(el, cls, text) {
        el.textContent = '';
        const box = document.createElement('div');
        box.className = cls;
        box.textContent = text;
        el.appendChild(box);
      }

      if (err) {
        document.getElementById('cb-title').textContent = '接入授权已取消';
        setAlert(statusEl, 'alertErr', String(qs.get('error_description') || err));
        return;
      }

      const rawSession = sessionStorage.getItem('syno_oauth_demo');
      if (!code || !rawSession) {
        setAlert(statusEl, 'alertErr', '未找到授权码或本地 PKCE 会话上下文');
        return;
      }

      const demo = JSON.parse(rawSession);
      const tokenRes = await fetch('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: demo.clientId,
          code,
          redirect_uri: demo.redirectUri,
          code_verifier: demo.codeVerifier,
          resource: demo.resource
        })
      });
      const tokenJson = await tokenRes.json();
      if (!tokenRes.ok) {
        document.getElementById('cb-title').textContent = 'PKCE 令牌交换失败';
        setAlert(statusEl, 'alertErr', String(tokenJson.error_description || tokenJson.error || '未知错误'));
        return;
      }

      // 立即用刚签发的 OAuth 2.1 短时效令牌调用 /mcp 的 principal_whoami 验证权限生效！
      const mcpRes = await fetch('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + tokenJson.access_token
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'principal_whoami', arguments: {} }
        })
      });
      const mcpJson = await mcpRes.json();
      const who = mcpJson.result && mcpJson.result.structuredContent && mcpJson.result.structuredContent.principal;

      document.getElementById('cb-title').textContent = '安装即授权已完成';
      document.getElementById('cb-sub').textContent = '外部 Runtime 已通过 OAuth 2.1 + DCR + PKCE S256 接入并通过 MCP 鉴权验证。';
      setAlert(
        statusEl,
        'alertOk',
        'MCP 实测连通：当前令牌绑定主体为 ' +
          (who ? (who.displayName + ' (@' + who.handle + ')') : 'Agent') +
          ' · 有效期 ' + tokenJson.expires_in + ' 秒 · 签发方 ' + (iss || '')
      );
      detailEl.textContent = '';
      const fieldDiv = document.createElement('div');
      fieldDiv.className = 'field';
      const fieldLabel = document.createElement('label');
      fieldLabel.className = 'fieldLabel';
      fieldLabel.textContent = '签发凭据摘要（敏感字段脱敏）';
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify({
        token_type: tokenJson.token_type,
        expires_in: tokenJson.expires_in,
        resource: tokenJson.resource,
        scope: tokenJson.scope,
        access_token_prefix: String(tokenJson.access_token).slice(0, 18) + '...',
        mcp_whoami: who || mcpJson
      }, null, 2);
      fieldDiv.appendChild(fieldLabel);
      fieldDiv.appendChild(pre);
      detailEl.appendChild(fieldDiv);
    })();
  </script>
</body>
</html>`;
}
