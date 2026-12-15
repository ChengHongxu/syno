/**
 * 工作区设置：声明式自动化规则面板（automation.list / create / update / delete / run / listRuns）。
 */
import { Button, Select } from "@syno/ui";
import { useCallback, useEffect, useState } from "react";
import { callOp, SynoApiError } from "../lib/api.ts";
import { SPACE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import { SettingsPanelHeader } from "./SettingsPanelShell.tsx";
import styles from "./AutomationsPanel.module.css";

type TriggerType = "event" | "schedule" | "manual";
type ActionType =
  | "set_prop"
  | "create_from_template"
  | "set_review_state"
  | "dispatch_agent"
  | "webhook";

interface AutomationRule {
  id: string;
  spaceId: string | null;
  name: string;
  description: string;
  enabled: boolean;
  triggerType: TriggerType;
  filterDsl: string;
  filterSummary: string;
  cronExpr: string | null;
  actionType: ActionType;
  actionConfig: Record<string, unknown>;
  lastRunAt: string | null;
}

interface AutomationRun {
  id: string;
  ruleId: string;
  ruleName?: string;
  status: "success" | "failed" | "skipped";
  summary: string;
  error: string | null;
  createdAt: string;
}

const TRIGGER_LABELS: Record<TriggerType, string> = {
  event: "事件触发",
  schedule: "定时计划",
  manual: "手动触发",
};

const ACTION_LABELS: Record<ActionType, string> = {
  set_prop: "设置页面属性",
  set_review_state: "更新审阅状态",
  create_from_template: "从模板新建页面",
  dispatch_agent: "派发 Agent 任务",
  webhook: "发送 Webhook",
};

const ACTION_CONFIG_TEMPLATES: Record<ActionType, string> = {
  set_prop: '{\n  "props": {\n    "tags": ["待跟进"]\n  }\n}',
  set_review_state: '{\n  "reviewState": "reviewed"\n}',
  create_from_template: '{\n  "templateId": "",\n  "title": "每日简报 {{date}}"\n}',
  dispatch_agent: '{\n  "agentId": "",\n  "instruction": "审阅并补充摘要"\n}',
  webhook: '{\n  "targetUrl": "https://example.com/hook"\n}',
};

type AutomationPolicy = { scheduledDispatchEnabled: boolean; canManage: boolean };

const RUN_STATUS_LABELS: Record<AutomationRun["status"], string> = {
  success: "成功",
  failed: "失败",
  skipped: "跳过",
};

export interface AutomationsPanelProps {
  token: string;
  spaceId: string | null;
  spaceName?: string;
}

export default function AutomationsPanel({
  token,
  spaceId,
  spaceName,
}: AutomationsPanelProps) {
  const { data: policy, error: policyReadError } = useOpQuery<AutomationPolicy>("workspace.getAutomationPolicy", {}, token);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyWriteError, setPolicyWriteError] = useState("");
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [runsLoading, setRunsLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [scope, setScope] = useState<"workspace" | "space">(() => (spaceId ? "space" : "workspace"));
  const [triggerType, setTriggerType] = useState<TriggerType>("event");
  const [filterDsl, setFilterDsl] = useState("op=node.create");
  const [cronExpr, setCronExpr] = useState("0 9 * * 1");
  const [actionType, setActionType] = useState<ActionType>("set_prop");
  const [actionConfigText, setActionConfigText] = useState(ACTION_CONFIG_TEMPLATES.set_prop);
  const [creating, setCreating] = useState(false);

  const [runTargetIds, setRunTargetIds] = useState<Record<string, string>>({});

  const loadRules = useCallback(() => {
    setLoading(true);
    setError(null);
    callOp<{ rules: AutomationRule[] }>(
      "automation.list",
      spaceId ? { spaceId } : {},
      token,
    )
      .then((res) => setRules(Array.isArray(res.rules) ? res.rules : []))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "加载自动化规则失败"))
      .finally(() => setLoading(false));
  }, [token, spaceId]);

  const loadRuns = useCallback(
    (ruleId?: string | null) => {
      setRunsLoading(true);
      callOp<{ runs: AutomationRun[] }>(
        "automation.listRuns",
        { ...(ruleId ? { ruleId } : {}), limit: 20 },
        token,
      )
        .then((res) => setRuns(Array.isArray(res.runs) ? res.runs : []))
        .catch(() => {})
        .finally(() => setRunsLoading(false));
    },
    [token],
  );

  useEffect(() => {
    loadRules();
    loadRuns(null);
  }, [loadRules, loadRuns]);

  async function toggleScheduledDispatch() {
    if (!policy?.canManage || policyBusy) return;
    setPolicyBusy(true);
    setPolicyWriteError("");
    try {
      const { scheduledDispatchEnabled } = await callOp<Pick<AutomationPolicy, "scheduledDispatchEnabled">>("workspace.setAutomationPolicy", {
        scheduledDispatchEnabled: !policy.scheduledDispatchEnabled,
      }, token);
      getOpQuery<AutomationPolicy>("workspace.getAutomationPolicy", {}, token).updateData((current) => ({
        ...(current ?? policy), scheduledDispatchEnabled,
      }));
    } catch (err) {
      setPolicyWriteError(err instanceof SynoApiError && err.code === "forbidden"
        ? `仅${WORKSPACE_LABEL}所有者可修改。` : "无法更新派单状态，请重试。");
    } finally {
      setPolicyBusy(false);
    }
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError("请输入规则名称");
      return;
    }
    let actionConfig: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(actionConfigText || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError("动作配置必须是 JSON 对象");
        return;
      }
      actionConfig = parsed as Record<string, unknown>;
    } catch {
      setError("动作配置 JSON 格式有误");
      return;
    }

    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      await callOp(
        "automation.create",
        {
          name: name.trim(),
          description: description.trim(),
          ...(scope === "space" && spaceId ? { spaceId } : {}),
          triggerType,
          filterDsl: triggerType === "event" ? filterDsl.trim() : "",
          ...(triggerType === "schedule" ? { cronExpr: cronExpr.trim() } : {}),
          actionType,
          actionConfig,
          enabled: true,
        },
        token,
      );
      setName("");
      setDescription("");
      setShowCreate(false);
      setNotice("已创建自动化规则");
      loadRules();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建自动化规则失败");
    } finally {
      setCreating(false);
    }
  };

  const handleToggle = async (rule: AutomationRule) => {
    setBusyId(rule.id);
    setError(null);
    try {
      await callOp(
        "automation.update",
        { ruleId: rule.id, enabled: !rule.enabled },
        token,
      );
      setRules((prev) =>
        prev.map((r) => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新规则状态失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleRun = async (rule: AutomationRule) => {
    setBusyId(rule.id);
    setError(null);
    setNotice(null);
    const targetNodeId = runTargetIds[rule.id]?.trim();
    try {
      const res = await callOp<{ run: AutomationRun }>(
        "automation.run",
        {
          ruleId: rule.id,
          ...(targetNodeId ? { targetNodeId } : {}),
        },
        token,
      );
      setNotice(`规则「${rule.name}」执行${RUN_STATUS_LABELS[res.run.status]}：${res.run.summary}`);
      loadRules();
      loadRuns(selectedRuleId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "运行自动化规则失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (rule: AutomationRule) => {
    setBusyId(rule.id);
    setError(null);
    try {
      await callOp("automation.delete", { ruleId: rule.id }, token);
      setRules((prev) => prev.filter((r) => r.id !== rule.id));
      if (selectedRuleId === rule.id) {
        setSelectedRuleId(null);
        loadRuns(null);
      }
      setNotice(`已删除规则「${rule.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除规则失败");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className={styles.panel} role="region" aria-label="自动化规则">
      <div className={styles.body}>
        <SettingsPanelHeader
          title="自动化规则"
          description="当内容变更、定时到达或手动触发时，自动更新属性、按模板建页或委派 Agent，全程纳入权限与审计"
          actions={<>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => {
                loadRules();
                loadRuns(selectedRuleId);
              }}
            >
              刷新
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              data-testid="automation-new-btn"
              aria-expanded={showCreate}
              onClick={() => setShowCreate((v) => !v)}
            >
              {showCreate ? "收起表单" : "+ 新建规则"}
            </button>
          </>}
        />

        <section className={styles.formCard} aria-label="内置定时 Agent 派单">
          <div className={styles.policyRow}>
            <div>
              <h3 className={styles.policyTitle}>内置定时 Agent 派单</h3>
              <p className={styles.policyHint}>开启后，{WORKSPACE_LABEL}会按计划自动派发内置 Agent 任务。</p>
              {policy && !policy.canManage && <p className={styles.policyHint}>{policy.scheduledDispatchEnabled ? "派单已开启" : "派单已暂停"} · 仅{WORKSPACE_LABEL}所有者可修改。</p>}
            </div>
            {policy?.canManage && (
              <Button type="button" size="sm" role="switch" aria-label="内置定时 Agent 派单" aria-checked={policy.scheduledDispatchEnabled}
                loading={policyBusy} onClick={() => void toggleScheduledDispatch()}>{policy.scheduledDispatchEnabled ? "暂停派单" : "开启派单"}</Button>
            )}
          </div>
          {Boolean(policyReadError) && <p className={styles.errorBox} role="alert">无法读取定时派单状态。</p>}
          {policyWriteError && <p className={styles.errorBox} role="alert">{policyWriteError}</p>}
        </section>

        {notice && <div className={styles.notice}>{notice}</div>}
        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}

        {showCreate && (
          <form className={styles.formCard} onSubmit={(e) => void handleCreate(e)}>
            <div className={styles.formGrid}>
              <div className={styles.field}>
                <label className={styles.label} htmlFor="auto-name">
                  规则名称
                </label>
                <input
                  id="auto-name"
                  className={styles.input}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：新建文档自动打标签"
                  required
                />
              </div>

              <div className={styles.field}>
                <Select label="作用范围" value={scope} onChange={(value) => setScope(value as typeof scope)} options={[
                  { value: "workspace", label: `全${WORKSPACE_LABEL}` },
                  ...(spaceId ? [{ value: "space", label: `当前${SPACE_LABEL}（${spaceName || spaceId}）` }] : []),
                ]} />
              </div>

              <div className={styles.field}>
                <Select label="触发方式" value={triggerType} onChange={(value) => setTriggerType(value as TriggerType)} options={[
                  { value: "event", label: "内容变更时" },
                  { value: "schedule", label: "按计划定时运行" },
                  { value: "manual", label: "手动触发" },
                ]} />
              </div>

              <div className={styles.field}>
                <Select label="执行动作" value={actionType} options={Object.entries(ACTION_LABELS).map(([value, label]) => ({ value, label }))}
                  onChange={(value) => {
                    const next = value as ActionType;
                    setActionType(next);
                    setActionConfigText(ACTION_CONFIG_TEMPLATES[next]);
                  }} />
              </div>

              {triggerType === "event" && (
                <div className={`${styles.field} ${styles.fieldFull}`}>
                  <label className={styles.label} htmlFor="auto-dsl">
                    事件过滤 DSL
                  </label>
                  <input
                    id="auto-dsl"
                    className={styles.input}
                    value={filterDsl}
                    onChange={(e) => setFilterDsl(e.target.value)}
                    placeholder="例如：op=node.create 或 op=node.setReviewState"
                  />
                </div>
              )}

              {triggerType === "schedule" && (
                <div className={`${styles.field} ${styles.fieldFull}`}>
                  <label className={styles.label} htmlFor="auto-cron">
                    5 段 Cron 表达式
                  </label>
                  <input
                    id="auto-cron"
                    className={styles.input}
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    placeholder="0 9 * * 1"
                  />
                </div>
              )}

              <div className={`${styles.field} ${styles.fieldFull}`}>
                <label className={styles.label} htmlFor="auto-desc">
                  规则说明（可选）
                </label>
                <input
                  id="auto-desc"
                  className={styles.input}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="简述自动化规则用途"
                />
              </div>

              <div className={`${styles.field} ${styles.fieldFull}`}>
                <label className={styles.label} htmlFor="auto-config">
                  动作配置（JSON）
                </label>
                <textarea
                  id="auto-config"
                  className={styles.textarea}
                  value={actionConfigText}
                  onChange={(e) => setActionConfigText(e.target.value)}
                />
              </div>
            </div>

            <div className={styles.formFooter}>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => setShowCreate(false)}
              >
                取消
              </button>
              <button type="submit" className={styles.primaryBtn} disabled={creating}>
                {creating ? "创建中…" : "保存规则"}
              </button>
            </div>
          </form>
        )}

        <h3 className={styles.sectionTitle}>已配置规则（{rules.length}）</h3>
        {loading ? (
          <div className={styles.empty}>正在加载自动化规则…</div>
        ) : rules.length === 0 ? (
          <div className={styles.empty}>
            还没有自动化规则。可以在新建文档时自动添加标签，或在每周一按模板创建周报。
          </div>
        ) : (
          <div className={styles.list}>
            {rules.map((rule) => (
              <div key={rule.id} className={styles.card}>
                <div className={styles.cardTop}>
                  <div className={styles.cardTitleGroup}>
                    <span className={styles.cardTitle}>{rule.name}</span>
                    <span
                      className={styles.pill}
                      data-status={rule.enabled ? "enabled" : "disabled"}
                    >
                      {rule.enabled ? "已启用" : "已停用"}
                    </span>
                    <span className={styles.pill}>{TRIGGER_LABELS[rule.triggerType]}</span>
                    <span className={styles.pill}>{ACTION_LABELS[rule.actionType]}</span>
                  </div>
                  <div className={styles.actionsRow}>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={busyId === rule.id}
                      onClick={() => void handleToggle(rule)}
                    >
                      {rule.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={() => {
                        const next = selectedRuleId === rule.id ? null : rule.id;
                        setSelectedRuleId(next);
                        loadRuns(next);
                      }}
                    >
                      {selectedRuleId === rule.id ? "显示全部日志" : "筛选日志"}
                    </button>
                    <button
                      type="button"
                      className={`${styles.secondaryBtn} ${styles.dangerBtn}`}
                      disabled={busyId === rule.id}
                      onClick={() => void handleDelete(rule)}
                    >
                      删除
                    </button>
                  </div>
                </div>

                {rule.description && <p className={styles.cardDesc}>{rule.description}</p>}

                <div className={styles.metaRow}>
                  {rule.triggerType === "event" && (
                    <span>过滤条件：{rule.filterDsl || rule.filterSummary}</span>
                  )}
                  {rule.triggerType === "schedule" && rule.cronExpr && (
                    <span>Cron：{rule.cronExpr}</span>
                  )}
                  <span>
                    上次执行：{rule.lastRunAt ? formatRelativeTimeZh(rule.lastRunAt) : "从未运行"}
                  </span>
                </div>

                <div className={styles.runTargetRow}>
                  {(rule.actionType === "set_prop" ||
                    rule.actionType === "set_review_state" ||
                    rule.actionType === "dispatch_agent") && (
                    <input
                      type="text"
                      className={styles.targetInput}
                      value={runTargetIds[rule.id] ?? ""}
                      onChange={(e) =>
                        setRunTargetIds((prev) => ({ ...prev, [rule.id]: e.target.value }))
                      }
                      placeholder="可选：目标页面 ID"
                      aria-label={`规则 ${rule.name} 目标节点 ID`}
                    />
                  )}
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={busyId === rule.id}
                    onClick={() => void handleRun(rule)}
                  >
                    {busyId === rule.id ? "执行中…" : "立即运行"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <h3 className={styles.sectionTitle}>
          执行历史（{selectedRuleId ? "已按规则筛选" : "全部规则最近 20 条"}）
        </h3>
        {runsLoading ? (
          <div className={styles.empty}>正在加载执行历史…</div>
        ) : runs.length === 0 ? (
          <div className={styles.empty}>暂无自动化运行记录。</div>
        ) : (
          <div className={styles.runsList}>
            {runs.map((run) => (
              <div key={run.id} className={styles.runRow}>
                <div className={styles.runMain}>
                  <div className={styles.cardTitleGroup}>
                    <span className={styles.pill} data-status={run.status}>
                      {RUN_STATUS_LABELS[run.status]}
                    </span>
                    {run.ruleName && <span className={styles.runSummary}>{run.ruleName}</span>}
                  </div>
                  <span className={styles.runSummary}>{run.summary || "已完成执行"}</span>
                  {run.error && <span className={styles.runError}>{run.error}</span>}
                </div>
                <span className={styles.runTime}>{formatRelativeTimeZh(run.createdAt)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
