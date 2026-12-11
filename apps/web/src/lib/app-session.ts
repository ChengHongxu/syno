import type { PrincipalSelf } from "./api.ts";

export const COOKIE_SESSION_CHANGED = "syno:cookie-session-changed";
const SESSION_KEY = "syno_token";

export interface Session {
  token: string;
  identity?: { workspaceId: string; principal: PrincipalSelf; cookieGeneration?: string };
}

export function readSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const session = raw.startsWith("{") ? JSON.parse(raw) as Session : { token: raw };
    return typeof session?.token === "string" && session.token ? session : null;
  } catch {
    return null;
  }
}

export function writeSession(session: Session | null): void {
  try {
    if (session) sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else sessionStorage.removeItem(SESSION_KEY);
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
