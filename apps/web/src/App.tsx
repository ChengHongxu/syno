import { useState } from "react";
import Shell from "./layout/Shell.tsx";
import LoginPage from "./pages/LoginPage.tsx";

/** 极简的运行时会话状态。M1 只区分「有没有 token」。 */
export interface Session {
  token: string;
}

export default function App() {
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
        setSession(null);
      }}
    />
  );
}
