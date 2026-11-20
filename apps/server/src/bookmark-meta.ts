/**
 * 网页书签元数据抓取路由（N6-A）：GET /api/bookmark-meta?url=...
 *
 * 安全与稳定性约束：
 * - 必须携带合法 session/PAT；
 * - 严格限制 http: / https: 协议；
 * - 严防 SSRF：拦截 localhost / *.local / 私网 / 回环 / 云元数据 IP（含 DNS 解析后校验与跳转逐跳校验）；
 * - 命中内网/SSRF、抓取超时（3500ms）或非 HTML/网络错误时，一律优雅降级返回 HTTP 200（fetched: false），绝不返回 500。
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { FastifyInstance } from "fastify";
import { isPrivateOrReservedIp } from "@syno/operations";
import type { AuthResult } from "./auth.js";

export interface BookmarkMetaResult {
  url: string;
  title: string;
  description: string;
  favicon: string;
  image: string;
  fetched: boolean;
}

const FETCH_TIMEOUT_MS = 3500;
const MAX_HTML_BYTES = 64 * 1024;
const MAX_REDIRECTS = 2;

function fallbackMeta(parsed: URL): BookmarkMetaResult {
  return {
    url: parsed.toString(),
    title: parsed.hostname,
    description: "",
    favicon: "",
    image: "",
    fetched: false,
  };
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
    return true;
  }
  return false;
}

async function isSafePublicUrl(parsed: URL): Promise<boolean> {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isBlockedHostname(host)) return false;

  if (isIP(host) === 0) {
    try {
      const records = await lookup(host, { all: true });
      if (records.length === 0) return false;
      for (const r of records) {
        if (isPrivateOrReservedIp(r.address)) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMetaContent(html: string, attrName: "property" | "name", value: string): string {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(
      `<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*>`,
      "i",
    ),
    new RegExp(
      `<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*>`,
      "i",
    ),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) {
      const decoded = decodeHtmlEntities(m[1]);
      if (decoded) return decoded;
    }
  }
  return "";
}

function extractTitle(html: string): string {
  const og = extractMetaContent(html, "property", "og:title") || extractMetaContent(html, "name", "twitter:title");
  if (og) return og.slice(0, 300);
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m?.[1] ? decodeHtmlEntities(m[1]).slice(0, 300) : "";
}

function extractDescription(html: string): string {
  const desc =
    extractMetaContent(html, "property", "og:description") ||
    extractMetaContent(html, "name", "description") ||
    extractMetaContent(html, "name", "twitter:description");
  return desc.slice(0, 600);
}

function resolveMaybeUrl(raw: string, base: URL): string {
  if (!raw) return "";
  try {
    const resolved = new URL(raw, base);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return "";
    return resolved.toString().slice(0, 1024);
  } catch {
    return "";
  }
}

function extractImage(html: string, base: URL): string {
  const raw =
    extractMetaContent(html, "property", "og:image") ||
    extractMetaContent(html, "name", "twitter:image");
  return resolveMaybeUrl(raw, base);
}

function extractFavicon(html: string, base: URL): string {
  const patterns = [
    /<link\b[^>]*\brel\s*=\s*["'][^"']*\b(?:shortcut\s+icon|icon|apple-touch-icon)\b[^"']*["'][^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/i,
    /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\brel\s*=\s*["'][^"']*\b(?:shortcut\s+icon|icon|apple-touch-icon)\b[^"']*["'][^>]*>/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) {
      const url = resolveMaybeUrl(decodeHtmlEntities(m[1]), base);
      if (url) return url;
    }
  }
  return `${base.origin}/favicon.ico`;
}

async function readFirstBytes(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remain = maxBytes - total;
      const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

export async function fetchBookmarkMeta(rawUrl: string): Promise<BookmarkMetaResult | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const fallback = fallbackMeta(parsed);
  let current = parsed;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const safe = await isSafePublicUrl(current);
      if (!safe) return fallback;

      const res = await fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "SynoBookmarkBot/1.0 (+https://syno.local)",
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc || hop === MAX_REDIRECTS) return fallback;
        try {
          current = new URL(loc, current);
        } catch {
          return fallback;
        }
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return fallback;
      }

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
        await res.body?.cancel().catch(() => {});
        return fallback;
      }

      const html = await readFirstBytes(res, MAX_HTML_BYTES);
      const title = extractTitle(html) || current.hostname;
      const description = extractDescription(html);
      const image = extractImage(html, current);
      const favicon = extractFavicon(html, current);

      return {
        url: parsed.toString(),
        title,
        description,
        favicon,
        image,
        fetched: true,
      };
    }
    return fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export function registerBookmarkMetaRoutes(
  app: FastifyInstance,
  resolveReq: (req: { headers: { authorization?: string; cookie?: string } }) => Promise<AuthResult | null>,
): void {
  app.get("/api/bookmark-meta", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }
    const rawUrl = ((req.query as { url?: unknown } | undefined)?.url ?? "") as string;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      return reply.code(400).send({ error: { code: "bad_request", message: "缺少 url 参数" } });
    }
    const result = await fetchBookmarkMeta(rawUrl);
    if (!result) {
      return reply.code(400).send({
        error: { code: "bad_request", message: "仅支持合法的 http:// 或 https:// 网址" },
      });
    }
    return reply.code(200).send(result);
  });
}
