import { Button, Input } from "@syno/ui";
import { useEffect, useState, type FormEvent } from "react";
import { authHeaders, invalidateOpCache } from "../lib/api.ts";
import styles from "./ManagementPanel.module.css";

interface Account {
  displayName: string;
  handle: string;
  email: string | null;
  authKind: "pat" | "oauth" | "session";
}

const AUTH_LABELS = { pat: "个人访问令牌", oauth: "OAuth", session: "浏览器登录会话" };

export default function AccountPanel({ token }: { token: string }) {
  const [account, setAccount] = useState<Account>();
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    const controller = new AbortController();
    setAccount(undefined);
    setLoadError("");
    void fetch("/api/auth/status", { headers: authHeaders(token), credentials: "include", signal: controller.signal })
      .then(async (response) => {
        const data = await response.json() as { session?: Account | null };
        if (!response.ok || !data.session) throw new Error("无法读取当前登录账号。");
        setAccount(data.session);
      })
      .catch(() => { if (!controller.signal.aborted) setLoadError("无法读取当前登录账号。"); });
    return () => controller.abort();
  }, [token]);

  async function savePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !account) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setSaving(true);
    setFeedback(undefined);
    try {
      const response = await fetch("/api/auth/set-password", {
        method: "POST", credentials: "include", headers: { ...authHeaders(token), "content-type": "application/json" },
        body: JSON.stringify({ email: fields.get("email"), currentPassword: fields.get("currentPassword"), password: fields.get("password") }),
      });
      const data = await response.json() as { email: string; error?: { message?: string } };
      if (!response.ok) throw new Error(data.error?.message ?? "无法更新登录密码。");
      invalidateOpCache(token, ["principal.list"]);
      setAccount({ ...account, email: data.email });
      form.reset();
      setFeedback({ text: "已保存登录密码。" });
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : "无法更新登录密码。", error: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={`${styles.panel} ${styles.stack}`} aria-label="个人资料与安全">
      <h2 className={styles.title}>个人资料与安全</h2>
      {loadError && <p className={styles.error} role="alert">{loadError}</p>}
      {!account && !loadError && <p className={styles.hint} role="status">正在读取账号…</p>}
      {account && (
        <dl className={styles.details}>
          <dt>显示名</dt><dd>{account.displayName}</dd>
          <dt>账号标识</dt><dd>@{account.handle}</dd>
          <dt>邮箱</dt><dd>{account.email ?? "未绑定"}</dd>
          <dt>当前登录方式</dt><dd>{AUTH_LABELS[account.authKind]}</dd>
        </dl>
      )}
      <section className={styles.section} aria-label="登录会话">
        <h3 className={styles.sectionTitle}>登录会话</h3>
        <p className={styles.hint}>在侧栏底部的账号菜单中选择「退出登录」，可结束当前会话。修改邮箱登录密码会撤销其他浏览器登录会话。由组织管理的单点登录密码与会话请在组织的身份服务中管理。</p>
      </section>
      {account && (
        <details className={styles.section}>
          <summary className={styles.sectionTitle}>设置或修改邮箱登录密码</summary>
          <form className={styles.form} onSubmit={(event) => void savePassword(event)}>
            <Input label="登录邮箱" name="email" type="email" defaultValue={account.email ?? ""} autoComplete="username" required disabled={saving} />
            <Input label="当前密码" name="currentPassword" type="password" autoComplete="current-password" helperText="首次设置时可留空。" disabled={saving} />
            <Input label="新密码" name="password" type="password" autoComplete="new-password" minLength={8} maxLength={1024} required disabled={saving} />
            <Button type="submit" variant="primary" loading={saving}>保存密码</Button>
            {feedback && <p className={`${styles.feedback} ${feedback.error ? styles.error : ""}`} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
          </form>
        </details>
      )}
    </section>
  );
}
