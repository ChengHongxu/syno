import { lazy, Suspense, useEffect, useState } from "react";
import Shell from "./layout/Shell.tsx";
import LoginPage from "./pages/LoginPage.tsx";
import { authEpoch, authHeaders, resetPrincipalCache } from "./lib/api.ts";

/** 运行时会话状态：支持 Bearer 访问令牌或 HttpOnly Cookie（token = "cookie"）。 */
export interface Session {
  token: string;
}

const COOKIE_SESSION_CHANGED = "syno:cookie-session-changed";

function notifyCookieSessionChanged(): void {
  try { localStorage.setItem(COOKIE_SESSION_CHANGED, crypto.randomUUID()); } catch { /* storage unavailable */ }
}

// 展示页只给开发时看，不该进首屏包
const ComponentShowcase = lazy(() =>
  import("./pages/ComponentShowcase.tsx").then((m) => ({ default: m.ComponentShowcase })),
);

export default function App() {
  // URL 带 ?showcase 参数时显示组件展示页
  const showComponentShowcase = window.location.search.includes("showcase");

  const [session, setSession] = useState<Session | null>(() => {
    const t = sessionStorage.getItem("syno_token");
    return t ? { token: t } : null;
  });
  const [loggingOut, setLoggingOut] = useState(false);
  const [checkingCookie, setCheckingCookie] = useState(() => !sessionStorage.getItem("syno_token"));

  useEffect(() => {
    if (session) {
      setCheckingCookie(false);
      return;
    }
    let cancelled = false;
    fetch("/api/auth/status", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { session?: { id: string } | null } | null) => {
        if (cancelled) return;
        if (data?.session?.id) {
          sessionStorage.setItem("syno_token", "cookie");
          setSession({ token: "cookie" });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setCheckingCookie(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== COOKIE_SESSION_CHANGED || session?.token !== "cookie") return;
      resetPrincipalCache();
      sessionStorage.removeItem("syno_token");
      setCheckingCookie(true);
      setSession(null);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [session]);

  if (showComponentShowcase) {
    return (
      <Suspense fallback={null}>
        <ComponentShowcase />
      </Suspense>
    );
  }

  if (!session) {
    if (checkingCookie) return null;
    return (
      <LoginPage
        onLogin={(token, cookieChanged) => {
          resetPrincipalCache();
          if (cookieChanged) notifyCookieSessionChanged();
          sessionStorage.setItem("syno_token", token);
          setSession({ token });
        }}
      />
    );
  }

  if (loggingOut) return null;

  return (
    <Shell
      key={authEpoch}
      token={session.token}
      onLogout={async () => {
        const cur = session.token;
        resetPrincipalCache();
        setLoggingOut(true);
        try {
          await fetch("/api/auth/logout", {
            method: "POST",
            credentials: "include",
            headers: authHeaders(cur),
          });
        } catch {
          // 网络异常时仍继续清理本地状态
        }
        sessionStorage.removeItem("syno_token");
        notifyCookieSessionChanged();
        setSession(null);
        setLoggingOut(false);
      }}
    />
  );
}
