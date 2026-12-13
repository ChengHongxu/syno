import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import Shell from "./layout/Shell.tsx";
import { authEpoch, authHeaders, resetPrincipalCache } from "./lib/api.ts";

import { COOKIE_SESSION_CHANGED, fetchAuthStatus, notifyCookieSessionChanged, readSession, SERVER_OFFLINE_MESSAGE, writeSession, type AuthStatus, type Session } from "./lib/app-session.ts";

const LoginPage = lazy(() => import("./pages/LoginPage.tsx"));

// 展示页只给开发时看，不该进首屏包
const ComponentShowcase = lazy(() =>
  import("./pages/ComponentShowcase.tsx").then((m) => ({ default: m.ComponentShowcase })),
);

export default function App() {
  // URL 带 ?showcase 参数时显示组件展示页
  const showComponentShowcase = window.location.search.includes("showcase");

  const [session, setSession] = useState<Session | null>(readSession);
  const [loggingOut, setLoggingOut] = useState(false);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>();
  const [checkVersion, setCheckVersion] = useState(0);
  const retryStatus = useCallback(() => setCheckVersion((version) => version + 1), []);

  useEffect(() => {
    if (session || loggingOut || showComponentShowcase) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    let cancelled = false;
    fetchAuthStatus(controller.signal)
      .then((status) => {
        if (cancelled) return;
        setAuthStatus(status);
        if (status.session?.id) {
          const next = { token: "cookie" };
          writeSession(next);
          setSession(next);
        }
      })
      .catch(() => { if (!cancelled) setAuthStatus(null); })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [checkVersion, loggingOut, session, showComponentShowcase]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== COOKIE_SESSION_CHANGED || (session && session.token !== "cookie")) return;
      resetPrincipalCache();
      writeSession(null);
      setAuthStatus(undefined);
      setSession(null);
      retryStatus();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("online", retryStatus);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("online", retryStatus);
    };
  }, [retryStatus, session]);

  if (showComponentShowcase) {
    return (
      <Suspense fallback={null}>
        <ComponentShowcase />
      </Suspense>
    );
  }

  if (!session) {
    if (authStatus === undefined) return <p role="status">正在检查登录状态…</p>;
    return (
      <Suspense fallback={<p role="status">正在加载登录页…</p>}>
        <LoginPage
          authStatus={authStatus}
          connectionMessage={authStatus === null ? SERVER_OFFLINE_MESSAGE : undefined}
          onRetryConnection={retryStatus}
          onLogin={(token, cookieChanged) => {
            resetPrincipalCache();
            if (cookieChanged) notifyCookieSessionChanged();
            writeSession({ token });
            setSession({ token });
          }}
        />
      </Suspense>
    );
  }

  if (loggingOut) return <p role="status">正在退出登录…</p>;

  return (
    <Shell
      key={authEpoch}
      token={session.token}
      onLogout={async () => {
        const cur = session.token;
        resetPrincipalCache();
        writeSession(null);
        setLoggingOut(true);
        try {
          await fetch("/api/auth/logout", {
            method: "POST",
            credentials: "include",
            headers: authHeaders(cur),
            signal: AbortSignal.timeout(5000),
          });
        } catch {
          // 网络异常时仍继续清理本地状态
        }
        notifyCookieSessionChanged();
        setAuthStatus({ initialized: true });
        setSession(null);
        setLoggingOut(false);
      }}
    />
  );
}
