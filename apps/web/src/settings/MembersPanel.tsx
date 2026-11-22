import { useCallback, useEffect, useMemo, useState } from "react";
import { EmptyState } from "@syno/ui";
import { callOp, getPrincipalSelf } from "../lib/api.ts";
import styles from "./MembersPanel.module.css";

interface MemberPrincipal {
  id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  displayName: string;
  email?: string | null;
  status: string;
  lastActiveAt: string | null;
  createdAt: string;
}

export interface MembersPanelProps {
  token: string;
  onOpenPermissions: (principalId: string) => void;
  onOpenOrgs: () => void;
}

function initialChar(name: string): string {
  const ch = Array.from(name.trim())[0] ?? "?";
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

function formatRelative(iso: string | null): string {
  if (!iso) return "尚未活跃";
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return "刚刚活跃";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}

export default function MembersPanel({
  token,
  onOpenPermissions,
  onOpenOrgs,
}: MembersPanelProps) {
  const [members, setMembers] = useState<MemberPrincipal[]>([]);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadMembers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [listData, self] = await Promise.all([
        callOp<{ principals: MemberPrincipal[] }>("principal.list", {}, token),
        getPrincipalSelf(token).catch(() => null),
      ]);
      setMembers(listData.principals.filter((p) => p.kind === "human"));
      if (self) setSelfId(self.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载成员列表失败");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return members;
    return members.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.handle.toLowerCase().includes(q) ||
        (m.email && m.email.toLowerCase().includes(q)),
    );
  }, [members, query]);

  return (
    <section className={styles.panel} role="region" aria-label="成员管理">
      <div className={styles.body}>
        <header className={styles.pageHead}>
          <div className={styles.pageIntro}>
            <h2 className={styles.pageTitle}>成员管理</h2>
            <p className={styles.pageDesc}>
              查看当前工作区的人类成员，快速检查其权限边界或通过组织邀请新成员加入。
            </p>
          </div>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={onOpenOrgs}
          >
            邀请成员
          </button>
        </header>

        <div className={styles.toolbar}>
          <div className={styles.searchWrap}>
            <svg
              className={styles.searchIcon}
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              type="search"
              className={styles.searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="按姓名、标识或邮箱搜索成员…"
              aria-label="搜索成员"
              data-focus-ring="none"
            />
          </div>
          <span className={styles.countText}>
            {query.trim()
              ? `匹配 ${filtered.length} / ${members.length} 位成员`
              : `共 ${members.length} 位成员`}
          </span>
        </div>

        {loading && <div className={styles.stateText}>正在加载成员列表…</div>}

        {!loading && error && (
          <div className={styles.errorBox} role="alert">
            <span>{error}</span>
            <button type="button" className={styles.retryBtn} onClick={() => void loadMembers()}>
              重试
            </button>
          </div>
        )}

        {!loading && !error && filtered.length === 0 && (
          <EmptyState>
            <p className={styles.emptyTitle}>
              {query.trim() ? "没有匹配的成员" : "暂无人类成员"}
            </p>
            <p className={styles.emptyDesc}>
              {query.trim()
                ? "请尝试更换姓名、标识或邮箱关键词。"
                : "前往「组织与 SSO」创建组织并邀请团队成员加入。"}
            </p>
          </EmptyState>
        )}

        {!loading && !error && filtered.length > 0 && (
          <ul className={styles.memberList} aria-label="工作区人类成员列表">
            {filtered.map((m) => {
              const isSelf = m.id === selfId;
              const isActive = m.status === "active";
              return (
                <li key={m.id} className={styles.memberRow}>
                  <span className={styles.avatar} aria-hidden="true">
                    {initialChar(m.displayName)}
                  </span>
                  <div className={styles.memberInfo}>
                    <div className={styles.nameLine}>
                      <span className={styles.displayName}>{m.displayName}</span>
                      {isSelf && <span className={styles.selfBadge}>当前账号</span>}
                    </div>
                    <div className={styles.subLine}>
                      <span>@{m.handle}</span>
                      {m.email && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{m.email}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className={styles.metaCol}>
                    <span className={isActive ? styles.statusActive : styles.statusPaused}>
                      {isActive ? "活跃" : m.status === "suspended" ? "已暂停" : m.status}
                    </span>
                    <span className={styles.activeTime}>{formatRelative(m.lastActiveAt)}</span>
                  </div>
                  <button
                    type="button"
                    className={styles.permBtn}
                    onClick={() => onOpenPermissions(m.id)}
                  >
                    查看权限
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <div className={styles.inviteFoot}>
          <span className={styles.inviteHint}>
            需要批量邀请成员、配置组织角色或接入企业 OIDC / SAML 单点登录？
          </span>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={onOpenOrgs}
          >
            前往组织与 SSO
          </button>
        </div>
      </div>
    </section>
  );
}
