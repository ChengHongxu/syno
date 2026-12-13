import { useState, type FormEvent } from "react";
import { MonitorIcon, MoonIcon, SunIcon } from "../components/icons.tsx";
import {
  applyThemePref,
  nextThemePref,
  readThemePref,
  THEME_LABEL,
  type ThemePref,
} from "../lib/theme.ts";
import type { AuthStatus } from "../lib/app-session.ts";
import styles from "./LoginPage.module.css";

interface Props {
  authStatus: AuthStatus | null;
  connectionMessage?: string;
  onRetryConnection: () => void;
  onLogin: (token: string, cookieChanged?: boolean) => void;
}

type AuthMode = "pat" | "password" | "bootstrap";

export default function LoginPage({ authStatus, connectionMessage, onRetryConnection, onLogin }: Props) {
  const [selectedMode, setMode] = useState<"pat" | "password" | null>(null);
  const initialized = authStatus?.initialized !== false;
  const authMode = new URLSearchParams(window.location.search).get("auth");
  const preferredMode = authMode === "pat" || authMode === "password" ? authMode : authStatus?.hasPasswordLogin ? "password" : "pat";
  const mode: AuthMode = initialized ? (selectedMode ?? preferredMode) : "bootstrap";
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [workspaceName, setWorkspaceName] = useState("我的同知空间");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [themePref, setThemePref] = useState<ThemePref>(() => readThemePref());

  async function submitPat(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const pat = token.trim();
      const authorization = `Bearer ${pat}`;
      const res = await fetch("/api/auth/pat-session", {
        method: "POST",
        credentials: "include",
        headers: { authorization },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        onLogin("cookie", true);
        return;
      }
      if (res.status >= 500) throw new Error("服务端暂不可用");
      if (res.status === 404 || res.status === 405) {
        const legacy = await fetch("/api/ops/principal.whoami", {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(5000),
        });
        if (legacy.status >= 500) throw new Error("服务端暂不可用");
        const data = legacy.ok ? await legacy.json() as { principal?: { kind: string } } : null;
        if (data?.principal?.kind === "human") {
          onLogin(pat);
          return;
        }
      }
      setError("请输入有效的人类成员个人访问令牌。");
    } catch {
      setError("无法连接到服务端，请确认服务正在运行。");
    } finally {
      setLoading(false);
    }
  }

  async function submitPassword(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: email.trim(), password }),
        signal: AbortSignal.timeout(5000),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: { message?: string } }
        | null;
      if (!res.ok || !data?.ok) {
        setError(data?.error?.message ?? "邮箱或密码不正确，请重试。");
        return;
      }
      // 使用 HttpOnly Cookie 会话标识登录工作台
      onLogin("cookie", true);
    } catch {
      setError("无法连接到服务端，请确认服务正在运行。");
    } finally {
      setLoading(false);
    }
  }

  async function submitBootstrap(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/auth/bootstrap", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceName: workspaceName.trim(),
          displayName: displayName.trim(),
          email: email.trim(),
          password,
        }),
        signal: AbortSignal.timeout(5000),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: { message?: string } }
        | null;
      if (!res.ok || !data?.ok) {
        setError(data?.error?.message ?? "创建首个管理员账号失败。");
        return;
      }
      onLogin("cookie", true);
    } catch {
      setError("无法连接到服务端，请确认服务正在运行。");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className={styles.root}>
      <button
        type="button"
        className={styles.themeToggle}
        onClick={() => {
          const next = nextThemePref(themePref);
          applyThemePref(next);
          setThemePref(next);
        }}
        title={`当前${THEME_LABEL[themePref]}，点击切换`}
        aria-label={`当前${THEME_LABEL[themePref]}，点击切换`}
      >
        {themePref === "light" ? <SunIcon /> : themePref === "dark" ? <MoonIcon /> : <MonitorIcon />}
        <span>{THEME_LABEL[themePref]}</span>
      </button>
      <main className={styles.card}>
        <h1 className={styles.title}>同知</h1>
        <p className={styles.sub}>
          {mode === "bootstrap" ? "首次启动 · 创建第一个管理员账号" : "自托管人机协作知识库"}
        </p>

        {connectionMessage && (
          <div className={styles.connectionStatus}>
            <span role="status">{connectionMessage}</span>
            <button type="button" onClick={onRetryConnection}>重试连接</button>
          </div>
        )}

        {initialized && (
          <div className={styles.tabs} role="tablist" aria-label="登录方式切换">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "password"}
              className={`${styles.tab} ${mode === "password" ? styles.tabActive : ""}`}
              onClick={() => {
                setMode("password");
                setError(null);
              }}
            >
              邮箱密码
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "pat"}
              className={`${styles.tab} ${mode === "pat" ? styles.tabActive : ""}`}
              onClick={() => {
                setMode("pat");
                setError(null);
              }}
            >
              访问令牌
            </button>
          </div>
        )}

        {mode === "pat" && (
          <form onSubmit={submitPat} className={styles.form} noValidate>
            <label className={styles.label} htmlFor="pat">
              个人访问令牌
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
        )}

        {mode === "password" && (
          <form onSubmit={submitPassword} className={styles.form} noValidate>
            <label className={styles.label} htmlFor="login-email">
              电子邮箱
            </label>
            <input
              id="login-email"
              type="email"
              className={styles.inputSans}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              autoComplete="email"
              required
            />
            <label className={styles.label} htmlFor="login-password">
              登录密码
            </label>
            <input
              id="login-password"
              type="password"
              className={styles.inputSans}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="至少 8 位密码"
              autoComplete="current-password"
              required
            />
            {error && (
              <p className={styles.error} role="alert">
                {error}
              </p>
            )}
            <button
              type="submit"
              className={styles.btn}
              disabled={loading || !email.trim() || !password}
            >
              {loading ? "登录中…" : "登录工作台"}
            </button>
          </form>
        )}

        {mode === "bootstrap" && (
          <form onSubmit={submitBootstrap} className={styles.form} noValidate>
            <label className={styles.label} htmlFor="boot-ws">
              工作空间名称
            </label>
            <input
              id="boot-ws"
              type="text"
              className={styles.inputSans}
              value={workspaceName}
              onChange={(e) => setWorkspaceName(e.target.value)}
              placeholder="我的同知空间"
              required
            />
            <label className={styles.label} htmlFor="boot-name">
              管理员姓名
            </label>
            <input
              id="boot-name"
              type="text"
              className={styles.inputSans}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="例如：张明"
              required
            />
            <label className={styles.label} htmlFor="boot-email">
              管理员邮箱
            </label>
            <input
              id="boot-email"
              type="email"
              className={styles.inputSans}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="admin@example.com"
              autoComplete="email"
              required
            />
            <label className={styles.label} htmlFor="boot-pw">
              设置密码
            </label>
            <input
              id="boot-pw"
              type="password"
              className={styles.inputSans}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="至少 8 位字符"
              autoComplete="new-password"
              required
            />
            {error && (
              <p className={styles.error} role="alert">
                {error}
              </p>
            )}
            <button
              type="submit"
              className={styles.btn}
              disabled={loading || !email.trim() || password.length < 8}
            >
              {loading ? "初始化中…" : "创建首个账号并进入"}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}
