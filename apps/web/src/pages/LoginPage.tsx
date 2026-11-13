import { useState, type FormEvent } from "react";
import styles from "./LoginPage.module.css";

interface Props {
  onLogin: (token: string) => void;
}

export default function LoginPage({ onLogin }: Props) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      // 必须打一个真正校验凭据的端点。/health 不认证，随便填一个 token
      // 都会返回 200，登录页就会放人进去、紧接着每个请求都 401。
      const res = await fetch("/api/ops/principal.whoami", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      if (!res.ok) {
        setError("无效的 Personal Access Token，请检查后重试。");
        return;
      }
      onLogin(token.trim());
    } catch {
      setError("无法连接到服务端，请确认 syno server 正在运行。");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className={styles.root}>
      <main className={styles.card}>
        <h1 className={styles.title}>同知</h1>
        <p className={styles.sub}>自托管人机协作知识库</p>
        <form onSubmit={submit} className={styles.form} noValidate>
          <label className={styles.label} htmlFor="pat">
            Personal Access Token
          </label>
          <input
            id="pat"
            type="password"
            className={styles.input}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="syno_pat_…"
            autoComplete="current-password"
            required
          />
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <button type="submit" className={styles.btn} disabled={loading || !token.trim()}>
            {loading ? "验证中…" : "进入"}
          </button>
        </form>
      </main>
    </div>
  );
}
