import { lazy, Suspense, useEffect, useState } from "react";
import Shell from "./layout/Shell.tsx";
import LoginPage from "./pages/LoginPage.tsx";
import { authHeaders, resetPrincipalCache } from "./lib/api.ts";
import { clearDocMetaCache } from "./lib/doc-cache.ts";

/** 运行时会话状态：支持 Bearer 访问令牌或 HttpOnly Cookie（token = "cookie"）。 */
export interface Session {
  token: string;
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
        onLogin={(token) => {
          sessionStorage.setItem("syno_token", token);
          setSession({ token });
        }}
      />
    );
  }

  return (
    <Shell
      token={session.token}
      onLogout={async () => {
        const cur = session.token;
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
        resetPrincipalCache();
        clearDocMetaCache();
        setSession(null);
      }}
    />
  );
}
