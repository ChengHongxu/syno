import { SettingsPanelShell } from "../settings/SettingsPanelShell.tsx";
import { Button } from "@syno/ui";
import { useEffect, useState, useCallback } from "react";
import { callOp } from "../lib/api.ts";
import { XIcon } from "../components/icons.tsx";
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

interface PlanSpec {
  id: "free" | "pro" | "team" | "enterprise";
  label: string;
  price: string;
  desc: string;
  seats: string;
  agents: string;
  writes: string;
}

const PLAN_SPECS: PlanSpec[] = [
  {
    id: "free",
    label: "免费版",
    price: "¥0 / 月",
    desc: "适合个人试用与轻量笔记",
    seats: "1 席位",
    agents: "2 个 Agent",
    writes: "200 次/日写入",
  },
  {
    id: "pro",
    label: "专业版",
    price: "¥29 / 月",
    desc: "适合小团队与高频 Agent 协作",
    seats: "5 席位",
    agents: "10 个 Agent",
    writes: "2,000 次/日写入",
  },
  {
    id: "team",
    label: "团队版",
    price: "¥99 / 月",
    desc: "适合成长期组织与完整治理",
    seats: "30 席位",
    agents: "50 个 Agent",
    writes: "不限每日写入",
  },
  {
    id: "enterprise",
    label: "企业版",
    price: "按需定制",
    desc: "专属部署、SSO 与定制 SLA",
    seats: "不限席位",
    agents: "不限 Agent",
    writes: "不限每日写入",
  },
];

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

  useEffect(() => {
    load();
  }, [load]);

  async function changePlan(planId: string) {
    setChanging(true);
    setTargetPlan(planId);
    setError(null);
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

  return (
    <SettingsPanelShell
      embedded={embedded}
      onClose={onClose}
      label="计费管理"
      className={embedded ? `${styles.panel} ${styles.panelEmbedded}` : styles.panel}
    >
      {!embedded && (
        <div className={styles.header}>
          <h2 className={styles.title}>计费与套餐</h2>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="关闭">
            <XIcon size={16} />
          </button>
        </div>
      )}

      {error && (
        <div className={styles.errorBanner} role="alert">
          {error}
        </div>
      )}

      {!billing && !error && <div className={styles.loading}>加载中…</div>}

      {billing && (
        <div className={styles.body}>
          {embedded && (
            <header className={styles.pageIntro}>
              <h2 className={styles.title}>计费与套餐</h2>
              <p className={styles.subtitle}>按人类席位与 Agent 活跃写入量计量，不按 Token 转售。</p>
            </header>
          )}

          {/* 当前套餐概览 */}
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>当前套餐</h3>
            <div className={styles.planCard}>
              <div className={styles.planHeaderRow}>
                <div className={styles.planRow}>
                  <span className={styles.planName}>
                    {PLAN_LABEL[billing.plan.id] ?? billing.plan.name}
                  </span>
                  <span
                    className={`${styles.statusBadge} ${
                      billing.subscription.status === "active" ? styles.statusOk : styles.statusWarn
                    }`}
                  >
                    {STATUS_LABEL[billing.subscription.status] ?? billing.subscription.status}
                  </span>
                </div>
                <span className={styles.planPriceSummary}>
                  {billing.plan.priceMonthly != null ? `¥${billing.plan.priceMonthly} / 月` : "按需定制"}
                </span>
              </div>
              <div className={styles.planMeta}>
                <span>席位上限：{fmt(billing.plan.maxSeats)}</span>
                <span>Agent 上限：{fmt(billing.plan.maxAgents)}</span>
                <span>每日写入上限：{fmt(billing.plan.maxWritesPerAgentDay)}</span>
              </div>
              {billing.subscription.trialEndsAt && (
                <div className={styles.trialNote}>
                  试用到期：{new Date(billing.subscription.trialEndsAt).toLocaleDateString("zh-CN")}
                </div>
              )}
            </div>
          </section>

          {/* 当前用量 */}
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

          {/* 套餐对比与切换 */}
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>套餐对比与切换</h3>
            <div className={styles.planGrid}>
              {PLAN_SPECS.map((spec) => {
                const isCurrent = billing.plan.id === spec.id;
                const isBusy = changing && targetPlan === spec.id;
                return (
                  <article
                    key={spec.id}
                    className={`${styles.planOptionCard} ${
                      isCurrent ? styles.planOptionCardActive : ""
                    }`}
                  >
                    <div className={styles.planOptionHead}>
                      <span className={styles.planOptionName}>{spec.label}</span>
                      {isCurrent && <span className={styles.currentPill}>当前</span>}
                    </div>
                    <div className={styles.planOptionPrice}>{spec.price}</div>
                    <p className={styles.planOptionDesc}>{spec.desc}</p>
                    <ul className={styles.planOptionSpecs}>
                      <li>{spec.seats}</li>
                      <li>{spec.agents}</li>
                      <li>{spec.writes}</li>
                    </ul>
                    <Button
                      variant="secondary"
                      className={`${styles.planOptionBtn} ${isCurrent ? styles.planOptionActive : ""}`}
                      onClick={() => {
                        if (!isCurrent) void changePlan(spec.id);
                      }}
                      disabled={changing || isCurrent}
                    >
                      {isBusy ? "切换中…" : isCurrent ? "当前套餐" : `切换至${spec.label}`}
                    </Button>
                  </article>
                );
              })}
            </div>
            <p className={styles.planNote}>
              实际付款通过外部支付平台完成，切换后须在外部完成支付方生效。
            </p>
          </section>
        </div>
      )}
    </SettingsPanelShell>
  );
}

function UsageStat({
  label,
  value,
  max,
  exceeded,
}: {
  label: string;
  value: number;
  max: number | null;
  exceeded: boolean;
}) {
  const rawPct = max != null && max > 0 ? Math.round((value / max) * 100) : null;
  const clampedPct = rawPct != null ? Math.min(100, rawPct) : null;
  const nearLimit = !exceeded && rawPct != null && rawPct >= 85;
  const fillTone = exceeded ? "danger" : nearLimit ? "warn" : "accent";

  return (
    <div className={`${styles.usageStat} ${exceeded ? styles.usageExceeded : ""}`}>
      <div className={styles.usageHead}>
        <span className={styles.usageLabel}>{label}</span>
        {exceeded ? (
          <span className={styles.usageTagDanger}>已超额</span>
        ) : nearLimit ? (
          <span className={styles.usageTagWarn}>接近上限</span>
        ) : clampedPct != null ? (
          <span className={styles.usagePct}>{rawPct}%</span>
        ) : (
          <span className={styles.usagePct}>不限</span>
        )}
      </div>
      <div className={styles.usageValue}>
        {value}
        {max != null ? <span className={styles.usageMax}> / {max}</span> : null}
      </div>
      {clampedPct != null && (
        <div
          className={styles.usageBar}
          role="progressbar"
          aria-label={`${label}用量`}
          aria-valuenow={value}
          aria-valuemin={0}
          aria-valuemax={max ?? undefined}
        >
          <div
            className={styles.usageBarFill}
            data-tone={fillTone}
            style={{ width: `${clampedPct}%` }}
          />
        </div>
      )}
    </div>
  );
}
