import { Button, Checkbox, DialogFooter, dismissOverlayOnEscape, DropdownMenu, EmptyState, IconButton, MenuItem, MenuSeparator, registerOverlay, Tabs } from "@syno/ui";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { XIcon } from "../components/icons.tsx";
import { callOp } from "../lib/api.ts";
import { SettingsPanelShell } from "../settings/SettingsPanelShell.tsx";
import sharedStyles from "../settings/SettingsPanelShared.module.css";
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
  { label: "数据库与记录变更", dsl: "type:collection,record op:collection.*,record.*" },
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
  const [filterDsl, setFilterDsl] = useState("actor:agent");
  const [enabled, setEnabled] = useState(true);
  const [allowLocal, setAllowLocal] = useState(false);

  const [preview, setPreview] = useState<FilterPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const previewRequest = useRef(0);
  const advanced = useRef<HTMLDetailsElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const isCustom = !FILTER_PRESETS.some((preset) => preset.dsl === filterDsl.trim());

  const [detailTab, setDetailTab] = useState<"config" | "deliveries">("config");
  const [deliverySnapshot, setDeliverySnapshot] = useState<{ subscriptionId: string; items: DeliveryView[] } | null>(null);
  const deliveryRequest = useRef(0);

  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);

  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const secretBanner = useRef<HTMLDivElement>(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const confirmId = useId();
  const moreActionsId = `${confirmId}-trigger`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const cancelDelete = useCallback(() => {
    setConfirmDelete(false);
    document.getElementById(moreActionsId)?.focus();
  }, [moreActionsId]);

  const registerConfirmation = useCallback((content: HTMLDivElement | null) => {
    if (!content) return;
    const unregister = registerOverlay({ id: confirmId, content, opener: document.getElementById(moreActionsId) });
    const onKeyDown = (event: KeyboardEvent) => dismissOverlayOnEscape(confirmId, event, cancelDelete);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      unregister();
    };
  }, [confirmId, moreActionsId, cancelDelete]);

  useLayoutEffect(() => {
    if (freshSecret && mobileTab === "detail") {
      secretBanner.current?.scrollIntoView({ block: "start", inline: "nearest" });
    }
  }, [freshSecret, mobileTab]);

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
      const request = ++deliveryRequest.current;
      try {
        const res = await callOp<{ deliveries: DeliveryView[] }>(
          "webhook.deliveries",
          { subscriptionId: subId, limit: 25 },
          token,
        );
        if (request === deliveryRequest.current) setDeliverySnapshot({ subscriptionId: subId, items: res.deliveries });
      } catch {
        if (request === deliveryRequest.current) setDeliverySnapshot(null);
      }
    },
    [token],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const activeSub =
    selectedId === "new" ? null : subscriptions.find((s) => s.id === selectedId) ?? null;
  const deliveries = deliverySnapshot?.subscriptionId === selectedId ? deliverySnapshot.items : [];

  useEffect(() => {
    setConfirmDelete(false);
    setDetailTab("config");
    setExpandedDeliveryId(null);
    clearPreview();
    setError(null);
    if (advanced.current) {
      advanced.current.open = !!activeSub && !FILTER_PRESETS.some((preset) => preset.dsl === activeSub.filterDsl.trim());
    }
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
      deliveryRequest.current++;
      setDeliverySnapshot(null);
    }
  }, [selectedId, activeSub?.id, loadDeliveries]);

  function clearPreview() {
    previewRequest.current++;
    setPreview(null);
    setPreviewError(null);
    setPreviewBusy(false);
  }

  function changeFilter(next: string) {
    setFilterDsl(next);
    clearPreview();
  }

  async function handlePreview() {
    const request = ++previewRequest.current;
    setPreviewBusy(true);
    setPreview(null);
    setPreviewError(null);
    try {
      const result = await callOp<FilterPreview>("webhook.previewFilter", { filterDsl }, token);
      if (request === previewRequest.current) setPreview(result);
    } catch (err: unknown) {
      if (request === previewRequest.current) {
        setPreviewError(err instanceof Error ? err.message : "试跑失败，请重试");
      }
    } finally {
      if (request === previewRequest.current) setPreviewBusy(false);
    }
  }

  async function copySecret(secret: string) {
    try {
      await navigator.clipboard.writeText(secret);
      setSecretCopied(true);
    } catch {
      setError("无法复制密钥，请手动选中并复制。");
    }
  }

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
      const message = err instanceof Error ? err.message : "保存失败";
      if (message.includes("过滤 DSL 语法错误") && advanced.current) {
        advanced.current.open = true;
        setPreviewError(message);
        filterInput.current?.focus();
      } else {
        setError(message);
      }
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
      setConfirmDelete(false);
      setDetailTab("deliveries");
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
      setNotice("已轮换签名密钥，请及时同步至接收端");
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
        `队列处理完成：处理事件 ${res.claimedEvents} 条，生成投递 ${res.enqueuedDeliveries} 条`,
      );
      await loadList(selectedId);
      if (activeSub) await loadDeliveries(activeSub.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "处理待发队列失败");
    } finally {
      setBusy(false);
    }
  }

  const configuration = (
    <form className={styles.section} onSubmit={handleSave}>
      <div className={styles.sectionHeader}>
        <h3 className={styles.sectionTitle}>{activeSub?.name ?? "新建事件订阅"}</h3>
        <div className={styles.actions}>
          <button
            type="button"
            className={sharedStyles.switchControl}
            role="switch"
            aria-label="启用此事件订阅"
            aria-checked={enabled}
            disabled={busy}
            onClick={() => setEnabled(!enabled)}
          >
            <span className={sharedStyles.switchTrack} aria-hidden="true" />
            <span aria-hidden="true">{enabled ? "已启用" : "已停用"}</span>
          </button>
          {activeSub && (
            <>
              <Button type="button" size="sm" onClick={() => void handleSendTest()} disabled={busy}>
                测试推送
              </Button>
              <DropdownMenu trigger="···" triggerProps={{ size: "sm", variant: "ghost", "aria-label": "更多订阅操作", id: moreActionsId, disabled: busy }}>
                <MenuItem onClick={() => void handleRotateSecret()}>轮换签名密钥</MenuItem>
                <MenuSeparator />
                <MenuItem danger onClick={() => setConfirmDelete(true)}>删除订阅</MenuItem>
              </DropdownMenu>
            </>
          )}
        </div>
      </div>

      {confirmDelete && (
        <div ref={registerConfirmation}>
          <DialogFooter className={styles.inlineConfirm} hint={`删除「${activeSub?.name}」后将停止发送事件。`}>
            <Button type="button" size="sm" autoFocus disabled={busy} onClick={cancelDelete}>取消</Button>
            <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => void handleDelete()}>确认删除</Button>
          </DialogFooter>
        </div>
      )}

      <div className={styles.fieldGrid}>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="wh-name">订阅名称</label>
          <input id="wh-name" className={styles.input} value={name} onChange={(e) => setName(e.target.value)}
            placeholder="例如：代码审查通知" required />
        </div>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="wh-desc">用途备注（可选）</label>
          <input id="wh-desc" className={styles.input} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        <div className={`${styles.field} ${styles.fieldFull}`}>
          <label className={styles.label} htmlFor="wh-url">接收地址（HTTPS）</label>
          <input id="wh-url" className={styles.monoInput} value={targetUrl} onChange={(e) => setTargetUrl(e.target.value)}
            placeholder="https://runtime.example.com/webhooks/syno" required />
        </div>
        <div className={`${styles.field} ${styles.fieldFull}`}>
          <span id="wh-events" className={styles.label}>监听事件</span>
          <div className={styles.presetRow} role="group" aria-labelledby="wh-events">
            {FILTER_PRESETS.map((preset) => (
              <button key={preset.label} type="button" className={styles.presetChip}
                aria-pressed={filterDsl.trim() === preset.dsl} onClick={() => changeFilter(preset.dsl)}>
                {preset.label}
              </button>
            ))}
            {isCustom && (
              <button type="button" className={styles.presetChip} aria-pressed="true" onClick={() => {
                if (advanced.current) advanced.current.open = true;
                filterInput.current?.focus();
              }}>自定义规则</button>
            )}
          </div>
        </div>
      </div>

      <details ref={advanced} className={sharedStyles.advanced}>
        <summary>高级过滤与安全选项</summary>
        <div className={styles.advancedContent}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="wh-dsl">原始过滤规则（DSL）</label>
            <input id="wh-dsl" ref={filterInput} className={styles.monoInput} value={filterDsl} onChange={(e) => changeFilter(e.target.value)}
              aria-describedby="wh-dsl-hint" aria-invalid={Boolean(previewError?.includes("过滤 DSL 语法错误"))} />
            <span id="wh-dsl-hint" className={styles.hint}>
              支持 space: / type: / op: / risk&gt;= / actor: / status:。留空匹配全部事件。
            </span>
          </div>
          <div className={styles.actions}>
            <Button type="button" size="sm" loading={previewBusy} onClick={() => void handlePreview()}>试跑最近事件</Button>
          </div>
          {previewError && <div className={styles.errorAlert} role="alert">{previewError}</div>}
          {preview && (
            <div className={styles.previewBox} role="status">
              <strong>{preview.summary}</strong>
              <span>最近 {preview.scannedCount} 条事件中命中 {preview.matchedCount} 条</span>
              {preview.samples.length > 0 && (
                <ul className={styles.sampleList}>
                  {preview.samples.map((sample) => (
                    <li key={sample.id}><code>{sample.op}</code> · L{sample.riskClass} · {sample.nodeTitle ?? sample.actorKind}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {activeSub && (
            <div className={styles.field}>
              <span className={styles.label}>签名密钥 <code>{activeSub.secretMasked}</code></span>
              <span className={styles.hint}>轮换后旧密钥立即失效。可在「更多订阅操作」中生成新密钥，并同步到接收端。</span>
            </div>
          )}
          <div className={styles.field}>
            <label className={styles.checkboxLabel}>
              <Checkbox checked={allowLocal} onChange={(e) => setAllowLocal(e.target.checked)} />
              <span>允许本地演练地址（放行 127.0.0.1 / localhost）</span>
            </label>
            <div className={styles.actions}>
              <Button type="button" size="sm" variant="ghost" onClick={fillLoopbackDemo}>填入本地演练地址</Button>
            </div>
          </div>
        </div>
      </details>

      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={busy}>
          {selectedId === "new" ? "创建订阅" : "保存更改"}
        </Button>
      </div>
    </form>
  );

  const deliveryHistory = activeSub && (
    <section className={styles.section} aria-label="最近投递记录">
      <div className={styles.sectionHeader}>
        <h3 className={styles.sectionTitle}>最近投递记录</h3>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => void loadDeliveries(activeSub.id)}
          disabled={busy}
        >
          刷新投递记录
        </Button>
      </div>

      {deliveries.length === 0 ? (
        <EmptyState>
          尚无投递记录。使用「测试推送」或在工作区修改满足过滤规则的文档即可触发。
        </EmptyState>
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
                  aria-expanded={expanded}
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
                    <pre className={styles.preBlock} data-scroll-x="true">
                      {JSON.stringify(d.requestBody, null, 2)}
                    </pre>
                    {d.responseExcerpt && (
                      <>
                        <div className={styles.label}>接收端响应摘要</div>
                        <pre className={styles.preBlock} data-scroll-x="true">{d.responseExcerpt}</pre>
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
  );

  return (
    <SettingsPanelShell embedded={embedded} onClose={onClose} drawer label="事件订阅"
      className={embedded ? `${styles.container} ${styles.containerEmbedded}` : styles.container}>
      <header className={styles.header}>
        <div className={styles.headerTitleGroup}>
          <h2 className={styles.headerTitle}>事件订阅</h2>
          <span className={styles.headerSub}>工作区内容变更时，向外部服务或 Agent Runtime 发送实时通知</span>
        </div>
        {!embedded && (
          <IconButton type="button" className={styles.closeBtn} onClick={onClose} aria-label="关闭事件订阅面板">
            <XIcon size={16} />
          </IconButton>
        )}
      </header>

      <div className={styles.toolbar}>
        <div className={styles.toolbarInfo}>
          <span>当前订阅 {subscriptions.length} 条</span>
          {pendingOutboxCount > 0 && <span className={styles.queueBadge}>待发队列 · {pendingOutboxCount} 条</span>}
        </div>
        <div className={styles.actions}>
          {pendingOutboxCount > 0 && (
            <Button type="button" size="sm" onClick={() => void handleFlushOutbox()} disabled={busy}>立即投递队列</Button>
          )}
          <Button type="button" size="sm" disabled={busy} onClick={() => {
            setFreshSecret(null);
            setNotice(null);
            setSelectedId("new");
            setMobileTab("detail");
          }}>+ 新建订阅</Button>
        </div>
      </div>

      <div className={styles.mobileTabs} role="group" aria-label="事件订阅视图切换">
        <button type="button" className={styles.mobileTab} aria-pressed={mobileTab === "list"} onClick={() => {
          setConfirmDelete(false);
          setMobileTab("list");
        }}>
          订阅列表（{subscriptions.length}）
        </button>
        <button type="button" className={styles.mobileTab} aria-pressed={mobileTab === "detail"} onClick={() => setMobileTab("detail")}>
          {selectedId === "new" ? "新建配置" : "订阅详情"}
        </button>
      </div>

      <div className={styles.body}>
        <aside className={`${styles.listPane} ${mobileTab !== "list" ? styles.paneHiddenMobile : ""}`} aria-label="事件订阅列表">
          {subscriptions.length === 0 ? (
            <EmptyState>暂无事件订阅。新建后即可将工作区变更推送到外部服务。</EmptyState>
          ) : subscriptions.map((sub) => (
            <button key={sub.id} type="button" className={styles.subCard} title={`${sub.name} · ${sub.targetUrl}`}
              aria-current={sub.id === selectedId ? "true" : undefined} disabled={busy} onClick={() => {
                if (sub.id !== selectedId) {
                  setFreshSecret(null);
                  setNotice(null);
                  setSelectedId(sub.id);
                }
                setMobileTab("detail");
              }}>
              <span className={styles.subName}>{sub.name}</span>
              <span className={styles.statusPill} data-enabled={sub.enabled}>{sub.enabled ? "已启用" : "已停用"}</span>
            </button>
          ))}
        </aside>

        <div className={`${styles.detailPane} ${mobileTab !== "detail" ? styles.paneHiddenMobile : ""}`}>
          {freshSecret && (
            <div className={styles.bannerSecret} ref={secretBanner} role="status">
              <strong className={styles.bannerSecretTitle}>请保存签名密钥。完整密钥仅显示一次。</strong>
              <div className={styles.actions}>
                <code className={styles.secretCode}>{freshSecret}</code>
                <Button type="button" size="sm" onClick={() => void copySecret(freshSecret)}>{secretCopied ? "已复制" : "复制密钥"}</Button>
              </div>
            </div>
          )}
          {error && <div className={styles.errorAlert} role="alert">{error}</div>}
          {notice && <div className={styles.successAlert} role="status">{notice}</div>}

          {activeSub ? (
            <Tabs aria-label="订阅详情" value={detailTab} onChange={(next) => {
              setConfirmDelete(false);
              setDetailTab(next);
            }} options={[
              { value: "config", label: "基本配置", content: configuration },
              { value: "deliveries", label: `投递记录（${deliveries.length}）`, content: detailTab === "deliveries" ? deliveryHistory : <></> },
            ]} />
          ) : configuration}
        </div>
      </div>
    </SettingsPanelShell>
  );
}
