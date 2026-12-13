import type { PrincipalSelf } from "./api.ts";

export const COOKIE_SESSION_CHANGED = "syno:cookie-session-changed";
const SESSION_KEY = "syno_token";
const SCOPE_KEY = "syno_session_scope";

export interface Session {
  token: string;
  identity?: { workspaceId: string; principal: PrincipalSelf; cookieGeneration?: string };
}

// FNV-1a fingerprints high-entropy bearer tokens without storing a second copy.
function tokenFingerprint(token: string): string {
  let hash = 14695981039346656037n;
  for (const char of token) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0)!)) * 1099511628211n);
  }
  return hash.toString(16);
}

export function readSession(): Session | null {
  try {
    const token = sessionStorage.getItem(SESSION_KEY);
    if (!token) return null;
    if (token.startsWith("{")) {
      // Restore the storage format for tabs opened by the previous build.
      const legacy = JSON.parse(token) as Session;
      if (typeof legacy?.token !== "string" || !legacy.token) return null;
      writeSession(legacy);
      return legacy;
    }
    const rawScope = sessionStorage.getItem(SCOPE_KEY);
    if (rawScope) {
      try {
        const scope = JSON.parse(rawScope) as { fingerprint: string; identity: Session["identity"] };
        if (scope?.fingerprint === tokenFingerprint(token)) return { token, identity: scope.identity };
      } catch { /* malformed offline scope */ }
      sessionStorage.removeItem(SCOPE_KEY);
    }
    return { token };
  } catch {
    return null;
  }
}

export function writeSession(session: Session | null): void {
  try {
    sessionStorage.removeItem(SCOPE_KEY);
    if (!session) {
      sessionStorage.removeItem(SESSION_KEY);
      return;
    }
    // OAuth consent also reads this key. The cookie marker lets it use the same-origin session.
    sessionStorage.setItem(SESSION_KEY, session.token);
    if (session.identity) {
      sessionStorage.setItem(SCOPE_KEY, JSON.stringify({
        fingerprint: tokenFingerprint(session.token), identity: session.identity,
      }));
    }
  } catch { /* session can still be used in memory */ }
}

export function readCookieGeneration(): string | null {
  try { return localStorage.getItem(COOKIE_SESSION_CHANGED) ?? "initial"; }
  catch { return null; }
}

export function notifyCookieSessionChanged(): void {
  try {
    localStorage.setItem(COOKIE_SESSION_CHANGED, `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  } catch { /* storage unavailable */ }
}

export const SERVER_OFFLINE_MESSAGE = "服务端连接中断，当前处于离线模式";

export interface AuthStatus {
  initialized?: boolean;
  hasPasswordLogin?: boolean;
  session?: { id: string } | null;
}

export async function fetchAuthStatus(signal: AbortSignal): Promise<AuthStatus | null> {
  const response = await fetch("/api/auth/status", { credentials: "include", signal }).catch(() => null);
  if (!response || response.status >= 500) return null;
  if (!response.ok) return { session: null };
  return (await response.json().catch(() => null)) ?? { session: null };
}
