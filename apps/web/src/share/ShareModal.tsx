import { Button } from "@syno/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { callOp } from "../lib/api.ts";
import { NodePermissionsModal } from "../permissions/NodePermissionsModal.tsx";
import styles from "./ShareModal.module.css";

interface ShareLinkView {
  id: string;
  token: string;
  urlPath: string;
  targetType: "node" | "space";
  targetId: string;
  targetTitle: string;
  spaceId: string;
  nodeId: string | null;
  title: string;
  includeChildren: boolean;
  allowComments: boolean;
  allowIndexing: boolean;
  hasPassword: boolean;
  expiresAt: string | null;
  isExpired: boolean;
  isActive: boolean;
  viewCount: number;
  commentCount: number;
  lastViewedAt: string | null;
  createdBy: string;
  createdByName: string;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ShareOverviewResult {
  nodeId: string | null;
  nodeTitle: string | null;
  spaceId: string;
  spaceName: string;
  viewerCanPublishNode: boolean;
  viewerCanPublishSpace: boolean;
  nodeShares: ShareLinkView[];
  spaceShares: ShareLinkView[];
}

interface ShareCommentView {
  id: string;
  shareId: string;
  shareToken: string;
  nodeId: string;
  nodeTitle: string;
  blockId: string | null;
  authorName: string;
  authorContact: string | null;
  body: string;
  status: "visible" | "hidden";
  createdAt: string;
}

type ExpiryPreset = "never" | "24h" | "7d" | "30d" | "custom";

function computeExpiryIso(preset: ExpiryPreset, customLocal: string): string | null {
  if (preset === "never") return null;
  if (preset === "24h") return new Date(Date.now() + 24 * 3600_000).toISOString();
  if (preset === "7d") return new Date(Date.now() + 7 * 86_400_000).toISOString();
  if (preset === "30d") return new Date(Date.now() + 30 * 86_400_000).toISOString();
  if (!customLocal.trim()) return null;
  const d = new Date(customLocal);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function fmtTime(iso: string | null): string {
  if (!iso) return "永不过期";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export interface ShareModalProps {
  token: string;
  nodeId: string | null;
  spaceId: string;
  initialTab?: "node" | "space" | "comments";
  onClose: () => void;
  onOpenFullMatrix?: (objectRef: string) => void;
}

export function ShareModal({
  token,
  nodeId,
  spaceId,
  initialTab,
  onClose,
  onOpenFullMatrix,
}: ShareModalProps) {
  const defaultTab = initialTab ?? (nodeId ? "node" : "space");
  const [tab, setTab] = useState<"node" | "space" | "comments" | "permissions">(defaultTab);
  const [overview, setOverview] = useState<ShareOverviewResult | null>(null);
  const [comments, setComments] = useState<ShareCommentView[]>([]);
  const [canModerate, setCanModerate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // 创建表单状态
  const [title, setTitle] = useState("");
  const [password, setPassword] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");
  const [customExpiry, setCustomExpiry] = useState("");
  const [includeChildren, setIncludeChildren] = useState(true);
  const [allowComments, setAllowComments] = useState(true);
  const [allowIndexing, setAllowIndexing] = useState(true);

  // 行内修改密码展开状态
  const [pwdEditId, setPwdEditId] = useState<string | null>(null);
  const [pwdDraft, setPwdDraft] = useState("");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, cm] = await Promise.all([
        callOp<ShareOverviewResult>(
          "share.list",
          {
            nodeId: nodeId ?? undefined,
            spaceId,
          },
          token,
        ),
        callOp<{ canModerate: boolean; comments: ShareCommentView[] }>(
          "share.comments.list",
          nodeId ? { nodeId } : { spaceId },
          token,
        ),
      ]);
      setOverview(ov);
      setComments(cm.comments);
      setCanModerate(cm.canModerate);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载分享配置失败");
    } finally {
      setLoading(false);
    }
  }, [nodeId, spaceId, token]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const activeScope: "node" | "space" = tab === "space" || !nodeId ? "space" : "node";
  const canCreateInActiveScope = useMemo(() => {
    if (!overview) return false;
    return activeScope === "node" ? overview.viewerCanPublishNode : overview.viewerCanPublishSpace;
  }, [activeScope, overview]);

  const currentShares = useMemo(() => {
    if (!overview) return [];
    return activeScope === "node" ? overview.nodeShares : overview.spaceShares;
  }, [activeScope, overview]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!overview) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const expiresAt = computeExpiryIso(expiryPreset, customExpiry);
      if (expiryPreset === "custom" && !expiresAt) {
        setError("请选择有效的自定义过期时间");
        setBusy(false);
        return;
      }
      const res = await callOp<{ share: ShareLinkView }>(
        "share.create",
        {
          targetType: activeScope,
          targetId: activeScope === "node" ? overview.nodeId! : overview.spaceId,
          title: title.trim() || undefined,
          includeChildren: activeScope === "space" ? true : includeChildren,
          allowComments,
          allowIndexing: password.trim() ? false : allowIndexing,
          password: password.trim() || null,
          expiresAt,
        },
        token,
      );
      setTitle("");
      setPassword("");
      setExpiryPreset("never");
      setCustomExpiry("");
      setNotice(`已创建公开分享链接：${window.location.origin}${res.share.urlPath}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建分享链接失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleToggle(
    share: ShareLinkView,
    patch: Partial<{ allowComments: boolean; allowIndexing: boolean; includeChildren: boolean }>,
  ) {
    setBusy(true);
    setError(null);
    try {
      await callOp("share.update", { shareId: share.id, ...patch }, token);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新分享设置失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePassword(shareId: string, clear: boolean) {
    setBusy(true);
    setError(null);
    try {
      await callOp(
        "share.update",
        {
          shareId,
          password: clear ? "" : pwdDraft.trim(),
        },
        token,
      );
      setPwdEditId(null);
      setPwdDraft("");
      setNotice(clear ? "已移除访问密码" : "已更新访问密码，旧访客会话已失效");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "修改密码失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(share: ShareLinkView) {
    if (!window.confirm("撤销后外部访客将立即无法打开此链接，确认撤销？")) return;
    setBusy(true);
    setError(null);
    try {
      await callOp("share.revoke", { shareId: share.id }, token);
      setNotice("分享链接已撤销");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "撤销分享失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleModerate(commentId: string, action: "hide" | "show" | "delete") {
    if (action === "delete" && !window.confirm("永久删除该条访客评论？")) return;
    setBusy(true);
    setError(null);
    try {
      await callOp("share.comment.moderate", { commentId, action }, token);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "处理评论失败");
    } finally {
      setBusy(false);
    }
  }

  function copyLink(share: ShareLinkView) {
    const fullUrl = `${window.location.origin}${share.urlPath}`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(fullUrl);
    }
    setCopiedId(share.id);
    window.setTimeout(() => setCopiedId((prev) => (prev === share.id ? null : prev)), 1800);
  }

  return (
    <>
      <div className={styles.backdrop} onClick={onClose} aria-hidden="true" />
      <aside
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label="公开分享与访客评论"
      >
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 className={styles.title}>公开分享</h2>
            <p className={styles.subtitle}>
              {overview
                ? overview.nodeTitle
                  ? `${overview.spaceName} / ${overview.nodeTitle}`
                  : overview.spaceName
                : "加载中…"}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭分享面板"
          >
            ✕
          </button>
        </div>

        <div className={styles.tabs} role="tablist">
          {nodeId && (
            <button
              type="button"
              role="tab"
              className={styles.tab}
              data-active={String(tab === "node")}
              aria-selected={tab === "node"}
              onClick={() => setTab("node")}
            >
              <span>当前页面</span>
              <span className={styles.badge}>{overview?.nodeShares.length ?? 0}</span>
            </button>
          )}
          <button
            type="button"
            role="tab"
            className={styles.tab}
            data-active={String(tab === "space")}
            aria-selected={tab === "space"}
            onClick={() => setTab("space")}
          >
            <span>整个空间</span>
            <span className={styles.badge}>{overview?.spaceShares.length ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            className={styles.tab}
            data-active={String(tab === "comments")}
            aria-selected={tab === "comments"}
            onClick={() => setTab("comments")}
          >
            <span>访客评论</span>
            <span className={styles.badge}>{comments.length}</span>
          </button>
          {nodeId && <Button variant="ghost" role="tab" className={styles.tab}
            aria-selected={tab === "permissions"} data-active={String(tab === "permissions")}
            onClick={() => setTab("permissions")}>权限</Button>}
        </div>

        <div className={styles.body}>
          {tab === "permissions" && nodeId ? (
            <NodePermissionsModal embedded token={token} nodeId={nodeId} onClose={onClose} onOpenFullMatrix={onOpenFullMatrix} />
          ) : <>
          {error && <div className={styles.errorBox} role="alert">{error}</div>}
          {notice && <div className={styles.successBox} role="status">{notice}</div>}

          {loading && !overview ? (
            <div className={styles.empty}>正在加载分享设置…</div>
          ) : tab === "comments" ? (
            <section className={styles.section}>
              <div className={styles.banner}>
                外部访客在公开分享页提交的评论会汇总在此。联系方式仅对具备发布权限的成员可见，不会在公开页面展示。
              </div>
              {comments.length === 0 ? (
                <div className={styles.empty}>暂无外部访客评论</div>
              ) : (
                <div className={styles.list}>
                  {comments.map((c) => (
                    <div key={c.id} className={styles.card}>
                      <div className={styles.cardHead}>
                        <span className={styles.cardTitle}>{c.authorName}</span>
                        <div className={styles.pillRow}>
                          <span className={styles.pill}>{c.nodeTitle}</span>
                          <span
                            className={`${styles.pill} ${
                              c.status === "visible" ? styles.pillActive : styles.pillWarn
                            }`}
                          >
                            {c.status === "visible" ? "公开展示" : "已隐藏"}
                          </span>
                        </div>
                      </div>
                      <p className={styles.commentBody}>{c.body}</p>
                      <div className={styles.metaText}>
                        <span>提交于 {fmtTime(c.createdAt)}</span>
                        {c.authorContact && <span>联系方式：{c.authorContact}</span>}
                      </div>
                      {canModerate && (
                        <div className={styles.cardActions}>
                          {c.status === "visible" ? (
                            <button
                              type="button"
                              className={styles.ghostBtn}
                              disabled={busy}
                              onClick={() => void handleModerate(c.id, "hide")}
                            >
                              隐藏评论
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={styles.ghostBtn}
                              disabled={busy}
                              onClick={() => void handleModerate(c.id, "show")}
                            >
                              恢复展示
                            </button>
                          )}
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            disabled={busy}
                            onClick={() => void handleModerate(c.id, "delete")}
                          >
                            删除
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          ) : (
            <>
              <div className={styles.banner}>
                {activeScope === "node"
                  ? "公开分享页采用服务端直出（SSR），自带 OpenGraph 与 SEO 元信息，未登录用户即可只读浏览。可按需启用密码保护、有效期与访客评论。"
                  : "空间分享会生成带左侧目录树的只读知识站，支持访问密码、有效期控制与 XML Sitemap，适合团队文档对外发布。"}
              </div>

              {canCreateInActiveScope ? (
                <form className={styles.formCard} onSubmit={(e) => void handleCreate(e)}>
                  <h3 className={styles.sectionTitle}>
                    {activeScope === "node" ? "新建页面分享链接" : "新建空间分享链接"}
                  </h3>
                  <div className={styles.formGrid}>
                    <div className={styles.field}>
                      <label className={styles.fieldLabel} htmlFor="share-title-input">
                        分享页标题（可选）
                      </label>
                      <input
                        id="share-title-input"
                        className={styles.input}
                        type="text"
                        maxLength={120}
                        placeholder={
                          activeScope === "node"
                            ? overview?.nodeTitle ?? "默认使用页面标题"
                            : overview?.spaceName ?? "默认使用空间名称"
                        }
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                      />
                    </div>
                    <div className={styles.field}>
                      <label className={styles.fieldLabel} htmlFor="share-password-input">
                        访问密码（可选，≥4 位）
                      </label>
                      <input
                        id="share-password-input"
                        className={styles.input}
                        type="password"
                        maxLength={128}
                        placeholder="留空表示免密公开访问"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                    </div>
                    <div className={styles.field}>
                      <label className={styles.fieldLabel} htmlFor="share-expiry-select">
                        链接有效期
                      </label>
                      <select
                        id="share-expiry-select"
                        className={styles.select}
                        value={expiryPreset}
                        onChange={(e) => setExpiryPreset(e.target.value as ExpiryPreset)}
                      >
                        <option value="never">永久有效</option>
                        <option value="24h">24 小时后过期</option>
                        <option value="7d">7 天后过期</option>
                        <option value="30d">30 天后过期</option>
                        <option value="custom">自定义过期时间</option>
                      </select>
                    </div>
                    {expiryPreset === "custom" && (
                      <div className={styles.field}>
                        <label className={styles.fieldLabel} htmlFor="share-expiry-custom">
                          到期时间
                        </label>
                        <input
                          id="share-expiry-custom"
                          className={styles.input}
                          type="datetime-local"
                          value={customExpiry}
                          onChange={(e) => setCustomExpiry(e.target.value)}
                        />
                      </div>
                    )}
                  </div>

                  <div className={styles.toggleRow}>
                    {activeScope === "node" && (
                      <label className={styles.checkLabel}>
                        <input
                          type="checkbox"
                          checked={includeChildren}
                          onChange={(e) => setIncludeChildren(e.target.checked)}
                        />
                        <span>包含子页面导航</span>
                      </label>
                    )}
                    <label className={styles.checkLabel}>
                      <input
                        type="checkbox"
                        checked={allowComments}
                        onChange={(e) => setAllowComments(e.target.checked)}
                      />
                      <span>允许访客评论</span>
                    </label>
                    <label className={styles.checkLabel}>
                      <input
                        type="checkbox"
                        checked={allowIndexing}
                        disabled={password.trim().length > 0}
                        onChange={(e) => setAllowIndexing(e.target.checked)}
                      />
                      <span>允许搜索引擎收录（SEO）</span>
                    </label>
                  </div>

                  <div className={styles.formActions}>
                    <Button type="submit" variant="primary" size="lg" disabled={busy}>
                      {busy ? "创建中…" : "生成公开分享链接"}
                    </Button>
                  </div>
                </form>
              ) : (
                <div className={styles.banner}>
                  当前账号缺少发布权限（需 publisher / owner），仅可查看已有公开分享链接。
                </div>
              )}

              <section className={styles.section}>
                <h3 className={styles.sectionTitle}>
                  <span>已有分享链接（{currentShares.length}）</span>
                </h3>
                {currentShares.length === 0 ? (
                  <div className={styles.empty}>尚未创建公开分享链接</div>
                ) : (
                  <div className={styles.list}>
                    {currentShares.map((s) => {
                      const fullUrl = `${window.location.origin}${s.urlPath}`;
                      return (
                        <div key={s.id} className={styles.card}>
                          <div className={styles.cardHead}>
                            <span className={styles.cardTitle}>
                              {s.title || s.targetTitle}
                            </span>
                            <div className={styles.pillRow}>
                              {s.isActive ? (
                                <span className={`${styles.pill} ${styles.pillActive}`}>生效中</span>
                              ) : s.revokedAt ? (
                                <span className={`${styles.pill} ${styles.pillDanger}`}>已撤销</span>
                              ) : (
                                <span className={`${styles.pill} ${styles.pillWarn}`}>已过期</span>
                              )}
                              {s.hasPassword && (
                                <span className={`${styles.pill} ${styles.pillWarn}`}>需密码</span>
                              )}
                              {s.allowComments && (
                                <span className={`${styles.pill} ${styles.pillAgent}`}>可评论</span>
                              )}
                              {s.allowIndexing && !s.hasPassword && (
                                <span className={styles.pill}>SEO 收录</span>
                              )}
                            </div>
                          </div>

                          <div className={styles.urlRow}>
                            <input
                              className={styles.urlInput}
                              type="text"
                              readOnly
                              value={fullUrl}
                              aria-label="公开分享链接"
                            />
                            <button
                              type="button"
                              className={styles.ghostBtn}
                              onClick={() => copyLink(s)}
                            >
                              {copiedId === s.id ? "已复制" : "复制"}
                            </button>
                            <a
                              className={styles.ghostBtn}
                              href={s.urlPath}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              打开
                            </a>
                          </div>

                          <div className={styles.metaText}>
                            <span>访问 {s.viewCount} 次</span>
                            <span>评论 {s.commentCount} 条</span>
                            <span>有效期：{fmtTime(s.expiresAt)}</span>
                            <span>创建人：{s.createdByName}</span>
                          </div>

                          {canCreateInActiveScope && !s.revokedAt && (
                            <>
                              <div className={styles.cardActions}>
                                <button
                                  type="button"
                                  className={styles.ghostBtn}
                                  disabled={busy}
                                  onClick={() =>
                                    void handleToggle(s, { allowComments: !s.allowComments })
                                  }
                                >
                                  {s.allowComments ? "关闭评论" : "开启评论"}
                                </button>
                                <button
                                  type="button"
                                  className={styles.ghostBtn}
                                  disabled={busy}
                                  onClick={() =>
                                    void handleToggle(s, { allowIndexing: !s.allowIndexing })
                                  }
                                >
                                  {s.allowIndexing ? "禁止收录" : "允许收录"}
                                </button>
                                <button
                                  type="button"
                                  className={styles.ghostBtn}
                                  disabled={busy}
                                  onClick={() => {
                                    setPwdEditId(pwdEditId === s.id ? null : s.id);
                                    setPwdDraft("");
                                  }}
                                >
                                  {s.hasPassword ? "修改/取消密码" : "设置密码"}
                                </button>
                                <button
                                  type="button"
                                  className={styles.dangerBtn}
                                  disabled={busy}
                                  onClick={() => void handleRevoke(s)}
                                >
                                  撤销链接
                                </button>
                              </div>

                              {pwdEditId === s.id && (
                                <div className={styles.editInline}>
                                  <input
                                    className={styles.input}
                                    type="password"
                                    placeholder="输入新密码（≥4 位）"
                                    value={pwdDraft}
                                    onChange={(e) => setPwdDraft(e.target.value)}
                                  />
                                  <Button
                                    type="button"
                                    variant="primary" size="lg"
                                    disabled={busy || pwdDraft.trim().length < 4}
                                    onClick={() => void handleSavePassword(s.id, false)}
                                  >
                                    保存密码
                                  </Button>
                                  {s.hasPassword && (
                                    <button
                                      type="button"
                                      className={styles.ghostBtn}
                                      disabled={busy}
                                      onClick={() => void handleSavePassword(s.id, true)}
                                    >
                                      取消密码
                                    </button>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
          </>}
        </div>
      </aside>
    </>
  );
}
