import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { Badge, Button, EmptyState, Input, Select } from "@syno/ui";
import { useRef, useState, type FormEvent } from "react";
import { authHeaders, callOp } from "../lib/api.ts";
import { formatPrincipalAccountStatus, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import { MEMBER_PASSWORD_MAX_LENGTH, MEMBER_PASSWORD_MIN_LENGTH, memberPasswordError } from "./member-password.ts";
import { SettingsConfirmDialog } from "./SettingsConfirmDialog.tsx";
import { useSettingsIdentity } from "./useSettingsIdentity.ts";
import styles from "./ManagementPanel.module.css";

interface Member {
  id: string;
  handle: string;
  displayName: string;
  email?: string | null;
  status: string;
  lastActiveAt: string | null;
}

type MemberStatus = "active" | "suspended";
type Directory = { principals: Member[] };
type Feedback = { text: string; error?: boolean };
const HUMAN_MEMBERS = { kind: "human" };
const ROLES = [
  { value: "viewer", label: "只读" },
  { value: "commenter", label: "可评论" },
  { value: "editor", label: "可编辑" },
  { value: "publisher", label: "可发布" },
  { value: "approver", label: "可审批" },
];

async function setInitialPassword(token: string, principalId: string, password: string) {
  const response = await fetch(`/api/auth/members/${encodeURIComponent(principalId)}/password`, {
    method: "POST", credentials: "include", headers: { ...authHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(data?.error?.message ?? "无法设置初始登录密码。");
  }
}

export interface MembersPanelProps {
  token: string;
  onOpenPermissions: (principalId: string) => void;
  embedded?: boolean;
}

export default function MembersPanel({ token, onOpenPermissions, embedded }: MembersPanelProps) {
  const { data, error, refresh } = useOpQuery<Directory>("principal.list", HUMAN_MEMBERS, token);
  const { identity, error: identityError, retry: retryIdentity } = useSettingsIdentity(token);
  const [query, setQuery] = useState("");
  const [showInvite, setShowInvite] = useState(false);
  const [role, setRole] = useState("viewer");
  const [inviting, setInviting] = useState(false);
  const [passwordPending, setPasswordPending] = useState<Member>();
  const passwordInput = useRef<HTMLInputElement>(null);
  const [confirmation, setConfirmation] = useState<{ member: Member; status: MemberStatus }>();
  const [updating, setUpdating] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();
  const [inviteFeedback, setInviteFeedback] = useState<Feedback>();
  const members = data?.principals ?? [];
  const needle = query.trim().toLocaleLowerCase();
  const filtered = members.filter((member) => [member.displayName, member.handle, member.email].some((field) => field?.toLocaleLowerCase().includes(needle)));
  const canManage = identity?.canManageWorkspace;

  function closeInvite() {
    setShowInvite(false);
    setInviteFeedback(undefined);
    setPasswordPending(undefined);
    setRole("viewer");
  }

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || inviting) return;
    const fields = new FormData(event.currentTarget);
    const displayName = String(fields.get("displayName") ?? "").trim();
    const handle = String(fields.get("handle") ?? "").trim();
    const email = String(fields.get("email") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    const passwordError = memberPasswordError(password, Boolean(passwordPending));
    if (passwordError) {
      setInviteFeedback({ text: passwordError, error: true });
      passwordInput.current?.focus();
      return;
    }
    if (!passwordPending && (!displayName || !handle || (password && !email))) {
      setInviteFeedback({ text: password && !email ? "设置初始密码时需要填写邮箱。" : "请填写显示名和账号标识。", error: true });
      return;
    }
    setInviting(true);
    setFeedback(undefined);
    setInviteFeedback(undefined);
    let member = passwordPending;
    try {
      if (!member) {
        ({ principal: member } = await callOp<{ principal: Member }>("principal.invite", { displayName, handle, ...(email ? { email } : {}), role }, token));
        const invited = member;
        getOpQuery<Directory>("principal.list", HUMAN_MEMBERS, token).updateData((current) =>
          current?.principals.some((item) => item.id === invited.id) ? current : { principals: [...(current?.principals ?? []), invited] },
        );
      }
      if (password) await setInitialPassword(token, member.id, password);
      setFeedback({ text: `已创建成员「${member.displayName}」${password ? "并设置初始登录密码" : ""}。` });
      closeInvite();
    } catch (err) {
      const failure = err instanceof Error ? err.message : "请重试。";
      if (member) {
        if (passwordInput.current) passwordInput.current.value = "";
        setPasswordPending(member);
      }
      setInviteFeedback({ text: member ? `成员已创建，初始密码设置失败。${failure} 请重新输入密码后重试，或选择「跳过并完成」。` : failure, error: true });
    } finally {
      setInviting(false);
    }
  }

  function skipPassword() {
    if (!passwordPending || inviting) return;
    setFeedback({ text: `已创建成员「${passwordPending.displayName}」，已跳过初始密码设置。` });
    closeInvite();
  }

  async function changeStatus(member: Member, status: MemberStatus) {
    if (!canManage || updating || member.id === identity.id) return;
    setConfirmation(undefined);
    setUpdating(true);
    setFeedback(undefined);
    try {
      await callOp("principal.setStatus", { principalId: member.id, status }, token);
      getOpQuery<Directory>("principal.list", HUMAN_MEMBERS, token).updateData((current) => ({
        principals: (current?.principals ?? []).map((item) => item.id === member.id ? { ...item, status } : item),
      }));
      setFeedback({ text: `「${member.displayName}」${formatPrincipalAccountStatus(status)}。` });
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : "无法更新成员状态。", error: true });
    } finally {
      setUpdating(false);
    }
  }

  return (
    <section className={`${styles.panel} ${styles.stack}`} aria-label="成员管理">
      <header className={styles.rowTitle}>
        <h2 className={styles.title}>成员管理</h2>
        {canManage && !showInvite && <Button type="button" variant="primary" onClick={() => setShowInvite(true)}>邀请成员</Button>}
      </header>
      {identityError && <div className={styles.actions}><p className={styles.error} role="alert">无法读取成员管理权限。</p><Button type="button" onClick={retryIdentity}>重试权限查询</Button></div>}
      {canManage && showInvite && (
        <form className={`${styles.section} ${styles.form}`} onSubmit={(event) => void invite(event)}>
          <h3 className={styles.sectionTitle}>{passwordPending ? `为「${passwordPending.displayName}」设置初始密码` : "邀请成员"}</h3>
          <div className={styles.fields}>
            {!passwordPending && <>
              <Input label="显示名" name="displayName" maxLength={80} required disabled={inviting} />
              <Input label="账号标识（handle）" name="handle" minLength={2} maxLength={40} pattern="[a-z0-9_\-]+" required disabled={inviting}
                helperText="2–40 个小写字母、数字、下划线或连字符。" />
              <Input label="邮箱" name="email" type="email" maxLength={320} autoComplete="off" disabled={inviting} />
              <Select label="初始角色" value={role} options={ROLES} disabled={inviting} onChange={(value) => setRole(String(value))} />
            </>}
            <Input ref={passwordInput} key="initial-password" label={passwordPending ? "初始登录密码" : "初始登录密码（可选）"} name="password" type="password"
              autoComplete="new-password" minLength={MEMBER_PASSWORD_MIN_LENGTH} maxLength={MEMBER_PASSWORD_MAX_LENGTH}
              required={Boolean(passwordPending)} aria-required={Boolean(passwordPending)} disabled={inviting}
              helperText={passwordPending ? undefined : "自托管成员可用邮箱和初始密码登录。"} />
          </div>
          {inviteFeedback && <p className={styles.error} role="alert">{inviteFeedback.text}</p>}
          <div className={styles.actions}>
            <Button type="button" disabled={inviting} onClick={passwordPending ? skipPassword : closeInvite}>{passwordPending ? "跳过并完成" : "取消"}</Button>
            <Button type="submit" variant="primary" loading={inviting}>{passwordPending ? "重试设置初始密码" : "创建成员"}</Button>
          </div>
        </form>
      )}
      {feedback && <p className={`${styles.feedback} ${feedback.error ? styles.error : ""}`} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
      <Input type="search" label="搜索成员" placeholder="显示名、账号标识或邮箱" value={query} onChange={(event) => setQuery(event.target.value)} />
      {!data && !error && <LoadingSkeleton label="正在加载成员列表…" />}
      {Boolean(error) && <div className={styles.actions}><p className={styles.error} role="alert">无法加载成员列表。</p><Button type="button" onClick={() => void refresh()}>重试</Button></div>}
      {data && (filtered.length ? (
        <ul className={styles.list} aria-label={`${WORKSPACE_LABEL}成员列表`}>
          {filtered.map((member) => {
            const self = member.id === identity?.id;
            const active = member.status === "active";
            const action = active ? "暂停" : "启用";
            return (
              <li key={member.id} className={styles.row}>
                <div>
                  <div className={styles.rowTitle}>
                    <strong>{member.displayName}</strong>
                    {self && <Badge>当前账号</Badge>}
                    <Badge tone={active ? "success" : "neutral"}>{formatPrincipalAccountStatus(member.status)}</Badge>
                  </div>
                  <p className={styles.hint}>@{member.handle}{member.email ? ` · ${member.email}` : ""}</p>
                  <p className={styles.hint}>最近操作 {formatRelativeTimeZh(member.lastActiveAt) || "暂无记录"}</p>
                </div>
                <div className={styles.actions}>
                  <Button type="button" size="sm" onClick={() => onOpenPermissions(member.id)}>查看权限</Button>
                  {canManage && (active || member.status === "suspended") && (
                    <Button type="button" size="sm" variant={active ? "danger" : "secondary"} disabled={self || updating}
                      title={self ? "无法暂停当前账号" : undefined} onClick={() => setConfirmation({ member, status: active ? "suspended" : "active" })}>{action}成员</Button>
                  )}
                </div>
                {confirmation?.member.id === member.id && (
                  <SettingsConfirmDialog embedded={embedded} danger={active} title={`${action}成员`} confirmLabel={`${action}成员`}
                    message={active ? `暂停「${member.displayName}」会撤销其登录会话并暂停访问。` : `启用后「${member.displayName}」可按原有授权访问${WORKSPACE_LABEL}。`}
                    onCancel={() => setConfirmation(undefined)} onConfirm={() => void changeStatus(member, confirmation.status)} />
                )}
              </li>
            );
          })}
        </ul>
      ) : <EmptyState>{needle ? "没有匹配的成员。" : "暂无成员。"}</EmptyState>)}
    </section>
  );
}
