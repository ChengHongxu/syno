import { lazy, Suspense, useState } from "react";
import Shell from "./layout/Shell.tsx";
import LoginPage from "./pages/LoginPage.tsx";
import { resetPrincipalCache } from "./lib/api.ts";

/** 极简的运行时会话状态。M1 只区分「有没有 token」。 */
export interface Session {
  token: string;
}

// 展示页只给开发时看，不该进首屏包
const ComponentShowcase = lazy(() =>
  import("./pages/ComponentShowcase.tsx").then((m) => ({ default: m.ComponentShowcase })),
);

export default function App() {
  // URL 带 ?showcase 参数时显示组件展示页
  const showComponentShowcase = window.location.search.includes('showcase');

  if (showComponentShowcase) {
    return (
      <Suspense fallback={null}>
        <ComponentShowcase />
      </Suspense>
    );
  }

  const [session, setSession] = useState<Session | null>(() => {
    const t = sessionStorage.getItem("syno_token");
    return t ? { token: t } : null;
  });

  if (!session) {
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
      onLogout={() => {
        sessionStorage.removeItem("syno_token");
        // 不清掉主体缓存，下一个账号可能拿到上一个账号的本地镜像键
        resetPrincipalCache();
        setSession(null);
      }}
    />
  );
}
