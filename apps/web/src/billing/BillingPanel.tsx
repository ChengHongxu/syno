import { useEffect, useState, useCallback } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./BillingPanel.module.css";

interface PlanInfo {
  id: string;
  name: string;
  maxSeats: number | null;
  maxAgents: number | null;
  maxWritesPerAgentDay: number | null;
  priceMonthly: number | null;
}

interface SubscriptionInfo {
  status: string;
  periodStart: string;
  periodEnd: string | null;
  trialEndsAt: string | null;
}

interface UsageInfo {
  humanSeats: number;
  agentCount: number;
  writesLastDay: number;
}

interface LimitsInfo {
  seatsExceeded: boolean;
  agentsExceeded: boolean;
  writesExceeded: boolean;
}

interface BillingStatus {
  plan: PlanInfo;
  subscription: SubscriptionInfo;
  usage: UsageInfo;
  limits: LimitsInfo;
}

interface Props {
  token: string;
  onClose: () => void;
  embedded?: boolean;
}

const PLAN_LABEL: Record<string, string> = {
  free: "免费版",
  pro: "专业版",
  team: "团队版",
  enterprise: "企业版",
};

const STATUS_LABEL: Record<string, string> = {
  active: "正常",
  trialing: "试用中",
  past_due: "逾期",
  canceled: "已取消",
};

function fmt(n: number | null): string {
  return n == null ? "不限" : String(n);
}

export default function BillingPanel({ token, onClose, embedded = false }: Props) {
  const [billing, setBilling] = useState<BillingStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [targetPlan, setTargetPlan] = useState<string | null>(null);

  const load = useCallback(() => {
    callOp<{ billing: BillingStatus }>("billing.status", {}, token)
      .then((d) => setBilling(d.billing))
      .catch((e) => setError(String(e?.message ?? "加载失败")));
  }, [token]);

  useEffect(() => { load(); }, [load]);

  async function changePlan(planId: string) {
    setChanging(true);
    setTargetPlan(planId);
    try {
      const d = await callOp<{ billing: BillingStatus }>("billing.changePlan", { planId }, token);
      setBilling(d.billing);
    } catch (e: unknown) {
      setError((e as Error)?.message ?? "切换失败");
    } finally {
      setChanging(false);
      setTargetPlan(null);
    }
  }

  const inner = (
    <div
      className={embedded ? `${styles.panel} ${styles.panelEmbedded}` : styles.panel}
      role={embedded ? "region" : "dialog"}
      aria-label="计费管理"
    >
      <div className={styles.header}>
        <h2 className={styles.title}>计费与套餐</h2>
        {!embedded && (
          <button className={styles.closeBtn} onClick={onClose} aria-label="关闭">✕</button>
        )}
      </div>

      {error && <div className={styles.errorBanner}>{error}</div>}

        {!billing && !error && <div className={styles.loading}>加载中…</div>}

        {billing && (
          <div className={styles.body}>
            {/* 当前套餐 */}
            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>当前套餐</h3>
              <div className={styles.planCard}>
                <div className={styles.planRow}>
                  <span className={styles.planName}>{PLAN_LABEL[billing.plan.id] ?? billing.plan.name}</span>
                  <span className={`${styles.statusBadge} ${billing.subscription.status === "active" ? styles.statusOk : styles.statusWarn}`}>
                    {STATUS_LABEL[billing.subscription.status] ?? billing.subscription.status}
                  </span>
                </div>
                <div className={styles.planMeta}>
                  <span>席位上限：{fmt(billing.plan.maxSeats)}</span>
                  <span>Agent 上限：{fmt(billing.plan.maxAgents)}</span>
                  <span>每日写入上限：{fmt(billing.plan.maxWritesPerAgentDay)}</span>
                  {billing.plan.priceMonthly != null && (
                    <span>月费：¥{billing.plan.priceMonthly}</span>
                  )}
                </div>
                {billing.subscription.trialEndsAt && (
                  <div className={styles.trialNote}>
                    试用到期：{new Date(billing.subscription.trialEndsAt).toLocaleDateString("zh-CN")}
                  </div>
                )}
              </div>
            </section>

            {/* 用量 */}
            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>当前用量</h3>
              <div className={styles.usageGrid}>
                <UsageStat
                  label="人类席位"
                  value={billing.usage.humanSeats}
                  max={billing.plan.maxSeats}
                  exceeded={billing.limits.seatsExceeded}
                />
                <UsageStat
                  label="Agent 数量"
                  value={billing.usage.agentCount}
                  max={billing.plan.maxAgents}
                  exceeded={billing.limits.agentsExceeded}
                />
                <UsageStat
                  label="今日 Agent 写入"
                  value={billing.usage.writesLastDay}
                  max={billing.plan.maxWritesPerAgentDay}
                  exceeded={billing.limits.writesExceeded}
                />
              </div>
            </section>

            {/* 升级 */}
            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>切换套餐</h3>
              <div className={styles.planGrid}>
                {(["free", "pro", "team", "enterprise"] as const).map((p) => (
                  <button
                    key={p}
                    className={`${styles.planOption} ${billing.plan.id === p ? styles.planOptionActive : ""}`}
                    onClick={() => { if (billing.plan.id !== p) changePlan(p); }}
                    disabled={changing || billing.plan.id === p}
                  >
                    {changing && targetPlan === p ? "切换中…" : PLAN_LABEL[p]}
                  </button>
                ))}
              </div>
            <p className={styles.planNote}>实际付款通过外部支付平台完成，切换后须在外部完成支付方生效。</p>
          </section>
        </div>
      )}
    </div>
  );

  if (embedded) return inner;

  return (
    <div className={styles.overlay} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {inner}
    </div>
  );
}

function UsageStat({ label, value, max, exceeded }: { label: string; value: number; max: number | null; exceeded: boolean }) {
  const pct = max != null ? Math.min(100, Math.round((value / max) * 100)) : null;
  return (
    <div className={`${styles.usageStat} ${exceeded ? styles.usageExceeded : ""}`}>
      <div className={styles.usageLabel}>{label}</div>
      <div className={styles.usageValue}>
        {value}{max != null ? ` / ${max}` : ""}
      </div>
      {pct != null && (
        <div className={styles.usageBar}>
          <div className={styles.usageBarFill} style={{ width: `${pct}%`, background: exceeded ? "var(--danger)" : "var(--accent)" }} />
        </div>
      )}
    </div>
  );
}
