/**
 * 事件订阅工作台（M3：outbox → webhook + 过滤 DSL）。
 *
 * 支持：
 * - 创建 / 编辑 / 启停 / 删除 Webhook 事件订阅
 * - 过滤 DSL 快捷预设与实时命中预览（空间、节点类型、操作通配、风险等级、触发主体）
 * - 一次性 HMAC-SHA256 签名密钥复制与轮换
 * - 一键发送演练推送、手动刷新待发 Outbox、展开查看投递载荷与响应状态码
 */
import { useCallback, useEffect, useState } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./WebhookPanel.module.css";

interface SubscriptionView {
  id: string;
  name: string;
  description: string;
  targetUrl: string;
  secretMasked: string;
  filterDsl: string;
  filterSummary: string;
  enabled: boolean;
  allowLocal: boolean;
  createdBy: string;
  lastTriggeredAt: string | null;
  lastStatusCode: number | null;
  failureCount: number;
  createdAt: string;
  updatedAt: string;
}

interface DeliveryView {
  id: string;
  subscriptionId: string;
  eventOp: string;
  isTest: boolean;
  status: "pending" | "success" | "failed" | "dead";
  attempt: number;
  maxAttempts: number;
  httpStatus: number | null;
  durationMs: number | null;
  requestBody: Record<string, unknown>;
  responseExcerpt: string | null;
  errorMessage: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

interface FilterPreview {
  summary: string;
  scannedCount: number;
  matchedCount: number;
  samples: Array<{
    id: string;
    op: string;
    riskClass: number;
    actorKind: string;
    nodeType: string | null;
    nodeTitle: string | null;
    createdAt: string;
  }>;
}

const FILTER_PRESETS: Array<{ label: string; dsl: string }> = [
  { label: "全部事件", dsl: "" },
  { label: "仅 Agent 改动", dsl: "actor:agent" },
  { label: "文档正文变更", dsl: "type:doc op:node.*" },
  { label: "集合与记录变更", dsl: "type:collection,record op:collection.*,record.*" },
  { label: "高风险动作（L2+）", dsl: "risk>=2" },
  { label: "Agent 高风险提案", dsl: "actor:agent risk>=2 status:pending_approval,applied" },
];

const DELIVERY_STATUS_LABEL: Record<DeliveryView["status"], string> = {
  success: "投递成功",
  pending: "投递中",
  failed: "失败待重试",
  dead: "重试耗尽",
};

function formatShortTime(iso: string | null): string {
  if (!iso) return "尚未触发";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export default function WebhookPanel({
  token,
  onClose,
  embedded = false,
}: {
  token: string;
  onClose: () => void;
  embedded?: boolean;
}) {
  const [subscriptions, setSubscriptions] = useState<SubscriptionView[]>([]);
  const [pendingOutboxCount, setPendingOutboxCount] = useState(0);
  const [selectedId, setSelectedId] = useState<string | "new">("new");
  const [mobileTab, setMobileTab] = useState<"list" | "detail">("list");

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [targetUrl, setTargetUrl] = useState("");
  const [filterDsl, setFilterDsl] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [allowLocal, setAllowLocal] = useState(false);

  const [preview, setPreview] = useState<FilterPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [deliveries, setDeliveries] = useState<DeliveryView[]>([]);
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);

  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadList = useCallback(
    async (preferId?: string | "new") => {
      try {
        const res = await callOp<{
          subscriptions: SubscriptionView[];
          pendingOutboxCount: number;
        }>("webhook.list", {}, token);
        setSubscriptions(res.subscriptions);
        setPendingOutboxCount(res.pendingOutboxCount);
        setSelectedId((prev) => {
          const target = preferId ?? prev;
          if (target === "new") {
            return res.subscriptions.length > 0 && preferId === undefined
              ? res.subscriptions[0]!.id
              : "new";
          }
          if (res.subscriptions.some((s) => s.id === target)) return target;
          return res.subscriptions[0]?.id ?? "new";
        });
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : "加载事件订阅失败");
      }
    },
    [token],
  );

  const loadDeliveries = useCallback(
    async (subId: string) => {
      try {
        const res = await callOp<{ deliveries: DeliveryView[] }>(
          "webhook.deliveries",
          { subscriptionId: subId, limit: 25 },
          token,
        );
        setDeliveries(res.deliveries);
      } catch {
        setDeliveries([]);
      }
    },
    [token],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (embedded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, embedded]);

  const activeSub =
    selectedId === "new" ? null : subscriptions.find((s) => s.id === selectedId) ?? null;

  useEffect(() => {
    setConfirmDelete(false);
    setError(null);
    if (activeSub) {
      setName(activeSub.name);
      setDescription(activeSub.description);
      setTargetUrl(activeSub.targetUrl);
      setFilterDsl(activeSub.filterDsl);
      setEnabled(activeSub.enabled);
      setAllowLocal(activeSub.allowLocal);
      void loadDeliveries(activeSub.id);
    } else {
      setName("");
      setDescription("");
      setTargetUrl("");
      setFilterDsl("actor:agent");
      setEnabled(true);
      setAllowLocal(false);
      setDeliveries([]);
    }
  }, [selectedId, activeSub?.id, loadDeliveries]);

  // 实时预览过滤 DSL 语法与最近事件命中情况
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      callOp<FilterPreview>("webhook.previewFilter", { filterDsl }, token)
        .then((res) => {
          if (cancelled) return;
          setPreview(res);
          setPreviewError(null);
        })
        .catch((e: unknown) => {
          if (cancelled) return;
          setPreview(null);
          setPreviewError(e instanceof Error ? e.message : "过滤规则语法有误");
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [filterDsl, token]);

  function fillLoopbackDemo() {
    const origin = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
      ? "http://127.0.0.1:8787"
      : window.location.origin;
    setTargetUrl(`${origin}/api/webhooks/loopback/agent-wakeup`);
    setAllowLocal(true);
    if (!name.trim()) {
      setName("外部 Runtime 唤醒订阅");
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (selectedId === "new") {
        const res = await callOp<{
          subscription: SubscriptionView;
          signingSecret: string;
        }>(
          "webhook.create",
          { name, description, targetUrl, filterDsl, enabled, allowLocal },
          token,
        );
        setFreshSecret(res.signingSecret);
        setSecretCopied(false);
        setNotice(`已创建订阅「${res.subscription.name}」`);
        await loadList(res.subscription.id);
        setMobileTab("detail");
      } else {
        const res = await callOp<{
          subscription: SubscriptionView;
          signingSecret: string | null;
        }>(
          "webhook.update",
          {
            subscriptionId: selectedId,
            name,
            description,
            targetUrl,
            filterDsl,
            enabled,
            allowLocal,
          },
          token,
        );
        setNotice(`已保存订阅「${res.subscription.name}」的配置`);
        await loadList(res.subscription.id);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleSendTest() {
    if (!activeSub) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await callOp<{
        deliveryId: string;
        status: "success" | "failed" | "dead";
        httpStatus: number | null;
        durationMs: number;
        errorMessage: string | null;
      }>("webhook.test", { subscriptionId: activeSub.id }, token);
      if (res.status === "success") {
        setNotice(`测试事件投递成功（HTTP ${res.httpStatus} · ${res.durationMs}ms）`);
      } else {
        setError(`测试事件投递未通过：${res.errorMessage ?? "远端未响应"}`);
      }
      await loadList(activeSub.id);
      await loadDeliveries(activeSub.id);
      setExpandedDeliveryId(res.deliveryId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "发送测试事件失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleRotateSecret() {
    if (!activeSub) return;
    setBusy(true);
    setError(null);
    try {
      const res = await callOp<{
        subscription: SubscriptionView;
        signingSecret: string | null;
      }>(
        "webhook.update",
        { subscriptionId: activeSub.id, rotateSecret: true },
        token,
      );
      if (res.signingSecret) {
        setFreshSecret(res.signingSecret);
        setSecretCopied(false);
      }
      setNotice("已轮换 HMAC 签名密钥，请及时同步至接收端");
      await loadList(activeSub.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "轮换密钥失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!activeSub) return;
    setBusy(true);
    setError(null);
    try {
      await callOp("webhook.delete", { subscriptionId: activeSub.id }, token);
      setFreshSecret(null);
      setNotice(`已删除订阅「${activeSub.name}」`);
      await loadList("new");
      setMobileTab("list");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleFlushOutbox() {
    setBusy(true);
    setError(null);
    try {
      const res = await callOp<{
        claimedEvents: number;
        enqueuedDeliveries: number;
        retriedDeliveries: number;
      }>("webhook.flushOutbox", {}, token);
      setNotice(
        `Outbox 扫描完成：处理事件 ${res.claimedEvents} 条，生成投递 ${res.enqueuedDeliveries} 条`,
      );
      await loadList(selectedId);
      if (activeSub) await loadDeliveries(activeSub.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "刷新 Outbox 失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={embedded ? `${styles.container} ${styles.containerEmbedded}` : styles.container}
      role={embedded ? "region" : "dialog"}
      aria-label="事件订阅"
    >
      <header className={styles.header}>
        <div className={styles.headerTitleGroup}>
          <h2 className={styles.headerTitle}>事件订阅</h2>
          <span className={styles.headerSub}>
            事务性 Outbox 经条件过滤后以 HMAC-SHA256 签名唤醒外部 Runtime
          </span>
        </div>
        {!embedded && (
          <div className={styles.headerRight}>
            <span className={styles.escHint}>ESC</span>
            <button
              type="button"
              className={styles.closeBtn}
              onClick={onClose}
              aria-label="关闭事件订阅面板"
            >
              ✕
            </button>
          </div>
        )}
      </header>

      <div className={styles.toolbar}>
        <div className={styles.toolbarInfo}>
          <span>当前订阅 {subscriptions.length} 条</span>
          <span className={styles.queueBadge}>待发 Outbox 队列：{pendingOutboxCount}</span>
        </div>
        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.btnSecondary}
            onClick={() => void handleFlushOutbox()}
            disabled={busy}
          >
            立即投递队列
          </button>
          <button
            type="button"
            className={styles.btnPrimary}
            onClick={() => {
              setFreshSecret(null);
              setNotice(null);
              setSelectedId("new");
              setMobileTab("detail");
            }}
          >
            + 新建订阅
          </button>
        </div>
      </div>

      <div className={styles.mobileTabs} role="tablist" aria-label="事件订阅视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === "list"}
          className={`${styles.mobileTab} ${mobileTab === "list" ? styles.mobileTabActive : ""}`}
          onClick={() => setMobileTab("list")}
        >
          订阅列表（{subscriptions.length}）
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === "detail"}
          className={`${styles.mobileTab} ${mobileTab === "detail" ? styles.mobileTabActive : ""}`}
          onClick={() => setMobileTab("detail")}
        >
          {selectedId === "new" ? "新建配置" : "详情与投递"}
        </button>
      </div>

      <div className={styles.body}>
        <aside
          className={`${styles.listPane} ${mobileTab !== "list" ? styles.paneHiddenMobile : ""}`}
          aria-label="事件订阅列表"
        >
          {subscriptions.length === 0 ? (
            <div className={styles.emptyList}>
              暂无事件订阅。
              <br />
              新建后即可按空间、节点类型或风险等级把变更实时推送到外部 Agent Runtime。
            </div>
          ) : (
            subscriptions.map((sub) => {
              const isSelected = sub.id === selectedId;
              return (
                <button
                  key={sub.id}
                  type="button"
                  className={`${styles.subCard} ${isSelected ? styles.subCardActive : ""}`}
                  onClick={() => {
                    setFreshSecret(null);
                    setNotice(null);
                    setSelectedId(sub.id);
                    setMobileTab("detail");
                  }}
                >
                  <div className={styles.subCardTop}>
                    <span className={styles.subName}>{sub.name}</span>
                    <span
                      className={`${styles.statusPill} ${
                        sub.enabled ? styles.statusEnabled : styles.statusDisabled
                      }`}
                    >
                      {sub.enabled ? "已启用" : "已停用"}
                    </span>
                  </div>
                  <div className={styles.subSummary}>{sub.filterSummary}</div>
                  <div className={styles.subMeta}>
                    {sub.lastStatusCode !== null
                      ? `最近 HTTP ${sub.lastStatusCode} · ${formatShortTime(sub.lastTriggeredAt)}`
                      : `尚未投递 · ${sub.targetUrl}`}
                  </div>
                </button>
              );
            })
          )}
        </aside>

        <main
          className={`${styles.detailPane} ${mobileTab !== "detail" ? styles.paneHiddenMobile : ""}`}
        >
          {freshSecret && (
            <div className={styles.bannerSecret} role="status">
              <div className={styles.bannerSecretTitle}>
                请立即保存此 HMAC-SHA256 签名密钥（仅在创建或轮换时完整展示一次）
              </div>
              <div className={styles.secretRow}>
                <code className={styles.secretCode}>{freshSecret}</code>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => {
                    void navigator.clipboard?.writeText(freshSecret);
                    setSecretCopied(true);
                  }}
                >
                  {secretCopied ? "已复制" : "复制密钥"}
                </button>
              </div>
            </div>
          )}

          {error && <div className={styles.errorAlert}>{error}</div>}
          {notice && <div className={styles.successAlert}>{notice}</div>}

          <form className={styles.section} onSubmit={handleSave}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>
                {selectedId === "new" ? "新建事件订阅" : `订阅配置 · ${activeSub?.name ?? ""}`}
              </h3>
              {activeSub && (
                <span className={styles.subMeta}>签名密钥：{activeSub.secretMasked}</span>
              )}
            </div>

            <div className={styles.fieldGrid}>
              <div className={styles.field}>
                <label className={styles.label} htmlFor="wh-name">
                  订阅名称
                </label>
                <input
                  id="wh-name"
                  className={styles.input}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：代码审查 Agent 唤醒器"
                  required
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="wh-desc">
                  用途备注
                </label>
                <input
                  id="wh-desc"
                  className={styles.input}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="选填：说明对接的外部 Runtime 或工作流"
                />
              </div>

              <div className={`${styles.field} ${styles.fieldFull}`}>
                <div className={styles.labelRow}>
                  <label className={styles.label} htmlFor="wh-url">
                    接收地址（HTTPS / HTTP）
                  </label>
                  <button
                    type="button"
                    className={styles.btnLink}
                    onClick={fillLoopbackDemo}
                  >
                    填入本地演练地址
                  </button>
                </div>
                <input
                  id="wh-url"
                  className={styles.monoInput}
                  value={targetUrl}
                  onChange={(e) => setTargetUrl(e.target.value)}
                  placeholder="https://runtime.example.com/webhooks/syno"
                  required
                />
              </div>

              <div className={`${styles.field} ${styles.fieldFull}`}>
                <div className={styles.labelRow}>
                  <label className={styles.label} htmlFor="wh-dsl">
                    事件过滤规则（DSL）
                  </label>
                  <span className={styles.previewMeta}>
                    支持 space: / type: / op: / risk&gt;= / actor: / status:
                  </span>
                </div>

                <div className={styles.presetRow}>
                  {FILTER_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      className={`${styles.presetChip} ${
                        filterDsl.trim() === p.dsl ? styles.presetChipActive : ""
                      }`}
                      onClick={() => setFilterDsl(p.dsl)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <input
                  id="wh-dsl"
                  className={styles.monoInput}
                  value={filterDsl}
                  onChange={(e) => setFilterDsl(e.target.value)}
                  placeholder="留空匹配全部已生效变更；例如：type:doc,record op:node.*,record.* risk>=1 actor:agent"
                />

                {previewError ? (
                  <div className={styles.errorAlert}>{previewError}</div>
                ) : (
                  preview && (
                    <div className={styles.previewBox}>
                      <div className={styles.previewSummary}>规则生效范围：{preview.summary}</div>
                      <div className={styles.previewMeta}>
                        试跑工作空间最近 {preview.scannedCount} 条事件，命中 {preview.matchedCount} 条
                      </div>
                      {preview.samples.length > 0 && (
                        <div className={styles.sampleList}>
                          {preview.samples.map((s) => (
                            <div key={s.id} className={styles.sampleItem}>
                              <span className={styles.sampleOp}>{s.op}</span>
                              <span>L{s.riskClass}</span>
                              <span className={styles.sampleTitle}>
                                {s.nodeTitle ? `《${s.nodeTitle}》` : s.actorKind}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                )}
              </div>
            </div>

            <div className={styles.checkboxRow}>
              <label className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                <span>启用此事件订阅</span>
              </label>
              <label className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={allowLocal}
                  onChange={(e) => setAllowLocal(e.target.checked)}
                />
                <span>允许本地演练地址（放行 127.0.0.1 / localhost，生产默认拦截内网 SSRF）</span>
              </label>
            </div>

            <div className={styles.btnRow}>
              <button
                type="submit"
                className={styles.btnPrimary}
                disabled={busy || Boolean(previewError)}
              >
                {selectedId === "new" ? "创建订阅" : "保存更改"}
              </button>

              {activeSub && (
                <>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    onClick={() => void handleSendTest()}
                    disabled={busy}
                  >
                    发送测试推送
                  </button>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    onClick={() => void handleRotateSecret()}
                    disabled={busy}
                  >
                    轮换签名密钥
                  </button>
                  {!confirmDelete ? (
                    <button
                      type="button"
                      className={styles.btnDanger}
                      onClick={() => setConfirmDelete(true)}
                      disabled={busy}
                    >
                      删除订阅
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={styles.btnDanger}
                        onClick={() => void handleDelete()}
                        disabled={busy}
                      >
                        确认永久删除
                      </button>
                      <button
                        type="button"
                        className={styles.btnSecondary}
                        onClick={() => setConfirmDelete(false)}
                        disabled={busy}
                      >
                        取消
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          </form>

          {activeSub && (
            <section className={styles.section} aria-label="最近投递记录">
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>最近投递记录（{deliveries.length}）</h3>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => void loadDeliveries(activeSub.id)}
                  disabled={busy}
                >
                  刷新投递记录
                </button>
              </div>

              {deliveries.length === 0 ? (
                <div className={styles.emptyList}>
                  尚无投递记录。点击上方「发送测试推送」或在工作空间修改满足过滤规则的文档即可触发。
                </div>
              ) : (
                <div className={styles.deliveryList}>
                  {deliveries.map((d) => {
                    const expanded = expandedDeliveryId === d.id;
                    const tagClass =
                      d.status === "success"
                        ? styles.deliveryTagOk
                        : d.status === "pending"
                          ? styles.deliveryTagPending
                          : styles.deliveryTagFail;
                    return (
                      <div key={d.id} className={styles.deliveryItem}>
                        <button
                          type="button"
                          className={styles.deliveryHead}
                          onClick={() => setExpandedDeliveryId(expanded ? null : d.id)}
                        >
                          <span className={tagClass}>{DELIVERY_STATUS_LABEL[d.status]}</span>
                          <span className={styles.deliveryOp}>{d.eventOp}</span>
                          {d.isTest && <span className={styles.queueBadge}>演练</span>}
                          <span className={styles.deliveryMeta}>
                            {d.httpStatus !== null ? `HTTP ${d.httpStatus}` : "无响应"}
                            {d.durationMs !== null ? ` · ${d.durationMs}ms` : ""}
                            {` · 第 ${d.attempt}/${d.maxAttempts} 次 · ${formatShortTime(d.createdAt)}`}
                          </span>
                        </button>
                        {expanded && (
                          <div className={styles.deliveryDetail}>
                            {d.errorMessage && (
                              <div className={styles.errorAlert}>错误信息：{d.errorMessage}</div>
                            )}
                            <div className={styles.label}>请求载荷（含签名校验源 JSON）</div>
                            <pre className={styles.preBlock}>
                              {JSON.stringify(d.requestBody, null, 2)}
                            </pre>
                            {d.responseExcerpt && (
                              <>
                                <div className={styles.label}>接收端响应摘要</div>
                                <pre className={styles.preBlock}>{d.responseExcerpt}</pre>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
