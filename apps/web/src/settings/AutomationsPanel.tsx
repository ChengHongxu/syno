/**
 * 工作区设置：声明式自动化规则面板（automation.list / create / update / delete / run / listRuns）。
 */
import { Button, DialogFooter, dismissOverlayOnEscape, DropdownMenu, MenuItem, MenuSeparator, registerOverlay, Select, Tabs } from "@syno/ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { callOp, invalidateOpCache, SynoApiError } from "../lib/api.ts";
import { SPACE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import { SettingsPanelHeader } from "./SettingsPanelShell.tsx";
import sharedStyles from "./SettingsPanelShared.module.css";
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
  status: "pending" | "success" | "failed" | "skipped";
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

const ACTION_TARGET_FIELDS = {
  create_from_template: { key: "templateId", label: "页面模板" },
  dispatch_agent: { key: "agentId", label: "接收任务的 Agent" },
  webhook: { key: "targetUrl", label: "接收地址" },
} as const;

const ACTION_CONFIG_TEMPLATES: Record<ActionType, string> = {
  set_prop: '{\n  "props": {\n    "tags": ["待跟进"]\n  }\n}',
  set_review_state: '{\n  "reviewState": "reviewed"\n}',
  create_from_template: '{\n  "templateId": "",\n  "title": "每日简报 {{date}}"\n}',
  dispatch_agent: '{\n  "agentId": "",\n  "instruction": "审阅并补充摘要"\n}',
  webhook: '{\n  "targetUrl": ""\n}',
};

const EVENT_PRESETS = [
  { value: "op:node.create", label: "新建页面" },
  { value: "op:node.updateProps", label: "修改页面属性" },
  { value: "op:node.setReviewState", label: "更新审阅状态" },
  { value: "actor:agent", label: "Agent 改动" },
];

const SCHEDULE_PRESETS = [
  { value: "0 9 * * *", label: "每日 09:00" },
  { value: "0 9 * * 1", label: "每周一 09:00" },
];

function acceptsRunTarget(rule: AutomationRule) {
  return rule.actionType === "set_prop" || rule.actionType === "set_review_state" || rule.actionType === "dispatch_agent"
    || (rule.actionType === "create_from_template" && !rule.spaceId && !rule.actionConfig.spaceId);
}

function parseActionConfig(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function ActionResourceSelect({ action, token, spaceId, value, disabled, onChange }: {
  action: "create_from_template" | "dispatch_agent";
  token: string;
  spaceId: string | null;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const template = action === "create_from_template";
  const { data, error } = useOpQuery<{
    templates?: Array<{ id: string; name: string }>;
    principals?: Array<{ id: string; displayName: string; handle: string; status: string }>;
  }>(template ? "template.list" : "principal.list", template ? (spaceId ? { spaceId } : {}) : { kind: "agent" }, token);
  const options = template
    ? data?.templates?.map(({ id, name }) => ({ value: id, label: name })) ?? []
    : data?.principals?.filter((agent) => agent.status === "active")
      .map(({ id, displayName, handle }) => ({ value: id, label: displayName || handle })) ?? [];
  if (value && !options.some((option) => option.value === value)) options.push({ value, label: value });
  return <Select label={ACTION_TARGET_FIELDS[action].label} required value={value} disabled={disabled}
    options={options} error={error ? "无法加载选项" : undefined}
    helperText={data && options.length === 0 ? (template ? "暂无可用的页面模板。" : "暂无已启用的 Agent。") : undefined}
    onChange={(next) => { if (typeof next === "string") onChange(next); }} />;
}

function TargetSpaceSelect({ token, value, disabled, helperText, onChange }: {
  token: string;
  value: string;
  disabled: boolean;
  helperText?: string;
  onChange: (value: string) => void;
}) {
  const { data, error } = useOpQuery<{ spaces: Array<{ id: string; name: string }> }>("space.list", {}, token);
  const options = data?.spaces.map(({ id, name }) => ({ value: id, label: name })) ?? [];
  if (value && !options.some((option) => option.value === value)) options.push({ value, label: value });
  return <Select label="目标空间" required value={value} disabled={disabled} options={options} helperText={helperText}
    error={error ? "无法加载空间" : undefined}
    onChange={(next) => { if (typeof next === "string") onChange(next); }} />;
}

function configString(config: Record<string, unknown> | null, key: string): string {
  const value = config?.[key];
  return typeof value === "string" ? value : "";
}

type AutomationPolicy = { scheduledDispatchEnabled: boolean; canManage: boolean };

const automationLists = ["automation.list", "automation.listRuns"];

const RUN_STATUS_LABELS: Record<AutomationRun["status"], string> = {
  pending: "待投递",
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
  const [view, setView] = useState<"rules" | "runs">("rules");
  const [runFilter, setRunFilter] = useState<{ id: string; name: string } | null>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const focusFilter = useRef(false);
  const { data: ruleData, error: ruleError } = useOpQuery<{ rules: AutomationRule[] }>(
    "automation.list", spaceId ? { spaceId } : {}, token,
  );
  const { data: runData, error: runError } = useOpQuery<{ runs: AutomationRun[] }>(
    "automation.listRuns", { ...(runFilter ? { ruleId: runFilter.id } : {}), limit: 20 }, token,
  );
  const rules = ruleData?.rules ?? [];
  const runs = runData?.runs ?? [];
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [scope, setScope] = useState<"workspace" | "space">(() => (spaceId ? "space" : "workspace"));
  const [triggerType, setTriggerType] = useState<TriggerType>("event");
  const [filterDsl, setFilterDsl] = useState(EVENT_PRESETS[0]!.value);
  const [cronExpr, setCronExpr] = useState(SCHEDULE_PRESETS[1]!.value);
  const [actionType, setActionType] = useState<ActionType>("set_prop");
  const [actionConfigText, setActionConfigText] = useState(ACTION_CONFIG_TEMPLATES.set_prop);
  const [scheduledPageDraft, setScheduledPageDraft] = useState("");
  const [scheduledSpaceDraft, setScheduledSpaceDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const actionConfig = parseActionConfig(actionConfigText);
  const targetField = ACTION_TARGET_FIELDS[actionType as keyof typeof ACTION_TARGET_FIELDS];
  const actionTargetValue = targetField ? configString(actionConfig, targetField.key) : "";
  const ruleSpaceId = scope === "space" ? spaceId : null;
  const needsScheduledPage = triggerType === "schedule" && (actionType === "set_prop" || actionType === "set_review_state");
  const needsScheduledSpace = triggerType === "schedule" && actionType === "create_from_template" && !ruleSpaceId;
  const configuredPage = configString(actionConfig, "targetNodeId").trim() || configString(actionConfig, "nodeId").trim();
  const configuredSpace = configString(actionConfig, "spaceId").trim();

  const [customTrigger, setCustomTrigger] = useState(false);
  const advanced = useRef<HTMLDetailsElement>(null);
  const triggerInput = useRef<HTMLInputElement>(null);
  const configInput = useRef<HTMLTextAreaElement>(null);
  const [runTarget, setRunTarget] = useState<{ id: string; value: string } | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const inlineActionId = useId();
  const activeRuleId = runTarget?.id ?? deleteId;
  const moreActionsId = activeRuleId ? `${inlineActionId}-trigger-${activeRuleId}` : null;

  const dismissInlineAction = useCallback(() => {
    setRunTarget(null);
    setDeleteId(null);
    if (moreActionsId) document.getElementById(moreActionsId)?.focus();
  }, [moreActionsId]);

  const registerInlineAction = useCallback((content: HTMLElement | null) => {
    if (!content || !moreActionsId) return;
    const unregister = registerOverlay({ id: inlineActionId, content, opener: document.getElementById(moreActionsId) });
    const onKeyDown = (event: KeyboardEvent) => dismissOverlayOnEscape(inlineActionId, event, dismissInlineAction);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      unregister();
    };
  }, [inlineActionId, moreActionsId, dismissInlineAction]);

  useEffect(() => {
    if (view === "runs" && focusFilter.current) {
      focusFilter.current = false;
      filterButton.current?.focus();
    }
  }, [view, runFilter]);

  function openAdvanced() {
    if (advanced.current) advanced.current.open = true;
  }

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

  function showConfigError(message: string) {
    setError(message);
    openAdvanced();
    configInput.current?.focus();
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError("请输入规则名称");
      return;
    }
    if (!actionConfig) {
      showConfigError("动作配置必须是有效的 JSON 对象");
      return;
    }
    if (targetField && !actionTargetValue.trim()) {
      setError(`${actionType === "webhook" ? "请填写" : "请选择"}${targetField.label}`);
      return;
    }

    if (needsScheduledPage && !configuredPage && !scheduledPageDraft.trim()) {
      setError("请填写定时运行的目标页面 ID");
      return;
    }
    if (needsScheduledSpace && !configuredSpace && !scheduledSpaceDraft) {
      setError("请选择定时建页的目标空间");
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
          ...(ruleSpaceId ? { spaceId: ruleSpaceId } : {}),
          triggerType,
          filterDsl: triggerType === "event" ? filterDsl.trim() : "",
          ...(triggerType === "schedule" ? { cronExpr: cronExpr.trim() } : {}),
          actionType,
          actionConfig: {
            ...actionConfig,
            ...(targetField ? { [targetField.key]: actionTargetValue.trim() } : {}),
            ...(needsScheduledPage && !configuredPage ? { targetNodeId: scheduledPageDraft.trim() } : {}),
            ...(needsScheduledSpace && !configuredSpace ? { spaceId: scheduledSpaceDraft } : {}),
          },
          enabled: true,
        },
        token,
      );
      setName("");
      setDescription("");
      setScheduledPageDraft("");
      setScheduledSpaceDraft("");
      setShowCreate(false);
      setNotice("已创建自动化规则");
      invalidateOpCache(token, automationLists);
    } catch (err) {
      const message = err instanceof Error ? err.message : "创建自动化规则失败";
      if (/Cron|过滤 DSL|targetUrl/.test(message)) openAdvanced();
      setError(message);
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
      invalidateOpCache(token, automationLists);
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新规则状态失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleRun = async (rule: AutomationRule, targetNodeId?: string) => {
    setBusyId(rule.id);
    setError(null);
    setNotice(null);
    try {
      const res = await callOp<{ run: AutomationRun }>(
        "automation.run",
        {
          ruleId: rule.id,
          ...(targetNodeId ? { targetNodeId } : {}),
        },
        token,
      );
      setRunTarget(null);
      setNotice(`规则「${rule.name}」执行${RUN_STATUS_LABELS[res.run.status]}：${res.run.summary}`);
      invalidateOpCache(token, automationLists);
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
      if (runFilter?.id === rule.id) setRunFilter(null);
      setDeleteId(null);
      setNotice(`已删除规则「${rule.name}」`);
      invalidateOpCache(token, automationLists);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除规则失败");
    } finally {
      setBusyId(null);
    }
  };

  function setActionTarget(value: string) {
    if (targetField && actionConfig) {
      setActionConfigText(JSON.stringify({ ...actionConfig, [targetField.key]: value }, null, 2));
    }
  }

  function changeView(next: typeof view) {
    setRunTarget(null);
    setDeleteId(null);
    setView(next);
  }

  const triggerPresets = triggerType === "schedule" ? SCHEDULE_PRESETS : EVENT_PRESETS;
  const triggerValue = triggerType === "schedule" ? cronExpr : filterDsl;
  const ruleList = (
    <div className={styles.tabContent}>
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
              <Select label="触发方式" value={triggerType} onChange={(value) => {
                setTriggerType(value as TriggerType);
                setCustomTrigger(false);
              }} options={[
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
                  setScheduledPageDraft("");
                  setScheduledSpaceDraft("");
                }} />
            </div>

            {(actionType === "create_from_template" || actionType === "dispatch_agent") && (
              <div className={`${styles.field} ${styles.fieldFull}`}>
                <ActionResourceSelect action={actionType} token={token} spaceId={ruleSpaceId}
                  value={actionTargetValue} disabled={!actionConfig} onChange={setActionTarget} />
              </div>
            )}
            {actionType === "webhook" && (
              <div className={`${styles.field} ${styles.fieldFull}`}>
                <label className={styles.label} htmlFor="auto-target-url">接收地址（HTTPS）</label>
                <input id="auto-target-url" className={styles.input} value={actionTargetValue} required disabled={!actionConfig}
                  placeholder="https://example.com/webhook" onChange={(e) => setActionTarget(e.target.value)} />
              </div>
            )}

            {needsScheduledPage && (
              <div className={`${styles.field} ${styles.fieldFull}`}>
                <label className={styles.label} htmlFor="auto-scheduled-page">目标页面 ID</label>
                <input id="auto-scheduled-page" className={styles.input} value={configuredPage || scheduledPageDraft}
                  required={!configuredPage} disabled={!actionConfig} readOnly={Boolean(configuredPage)}
                  title={configuredPage ? "此目标由高级 JSON 配置。" : undefined}
                  onChange={(e) => setScheduledPageDraft(e.target.value)} />
              </div>
            )}
            {needsScheduledSpace && (
              <div className={`${styles.field} ${styles.fieldFull}`}>
                <TargetSpaceSelect token={token} value={configuredSpace || scheduledSpaceDraft}
                  disabled={!actionConfig || Boolean(configuredSpace)}
                  helperText={configuredSpace ? "此目标由高级 JSON 配置。" : undefined} onChange={setScheduledSpaceDraft} />
              </div>
            )}

            {triggerType !== "manual" && (
              <div className={`${styles.field} ${styles.fieldFull}`}>
                <Select
                  label={triggerType === "event" ? "监听事件" : "运行频率（UTC）"}
                  value={customTrigger || !triggerPresets.some((preset) => preset.value === triggerValue) ? "custom" : triggerValue}
                  options={[...triggerPresets, { value: "custom", label: triggerType === "event" ? "自定义规则" : "自定义 Cron" }]}
                  onChange={(value) => {
                    if (typeof value !== "string") return;
                    const custom = value === "custom";
                    setCustomTrigger(custom);
                    if (custom) {
                      openAdvanced();
                      queueMicrotask(() => triggerInput.current?.focus());
                    } else if (triggerType === "event") {
                      setFilterDsl(value);
                    } else {
                      setCronExpr(value);
                    }
                  }}
                />
              </div>
            )}
          </div>

          <details className={sharedStyles.advanced} ref={advanced}>
            <summary>高级触发与 JSON 配置</summary>
            <div className={`${styles.formGrid} ${sharedStyles.advancedContent}`}>
              {triggerType === "event" && (
                <div className={`${styles.field} ${styles.fieldFull}`}>
                  <label className={styles.label} htmlFor="auto-dsl">
                    事件过滤 DSL
                  </label>
                  <input
                    id="auto-dsl"
                    ref={triggerInput}
                    className={styles.input}
                    value={filterDsl}
                    onChange={(e) => setFilterDsl(e.target.value)}
                    placeholder="例如：op:node.create 或 op:node.setReviewState"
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
                    ref={triggerInput}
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
                  ref={configInput}
                  className={styles.textarea}
                  value={actionConfigText}
                  onChange={(e) => setActionConfigText(e.target.value)}
                />
              </div>
            </div>
          </details>

          <div className={styles.formFooter}>
            <Button
              type="button"
              size="sm"
              onClick={() => setShowCreate(false)}
            >
              取消
            </Button>
            <Button type="submit" variant="primary" loading={creating}>
              {creating ? "创建中…" : "保存规则"}
            </Button>
          </div>
        </form>
      )}

      {!ruleData ? (
        !ruleError && <LoadingSkeleton label="正在加载自动化规则…" />
      ) : rules.length === 0 ? (
        <div className={styles.empty}>还没有自动化规则。可以在新建文档时自动添加标签。</div>
      ) : (
        <div className={styles.list}>
          {rules.map((rule) => (
            <div key={rule.id} className={styles.card}>
              <div className={styles.cardTop}>
                <span className={styles.cardTitle}>{rule.name}</span>
                <div className={styles.actionsRow}>
                  <button type="button" className={sharedStyles.switchControl} role="switch" aria-label={`启用规则「${rule.name}」`}
                    aria-checked={rule.enabled} disabled={busyId !== null} onClick={() => void handleToggle(rule)}>
                    <span className={sharedStyles.switchTrack} aria-hidden="true" />
                    <span aria-hidden="true">{rule.enabled ? "已启用" : "已停用"}</span>
                  </button>
                  <DropdownMenu trigger="···" triggerProps={{ size: "sm", variant: "ghost", "aria-label": `规则「${rule.name}」的更多操作`, id: `${inlineActionId}-trigger-${rule.id}` }}>
                    <MenuItem disabled={busyId !== null} onClick={() => {
                      setDeleteId(null);
                      if (acceptsRunTarget(rule)) setRunTarget({ id: rule.id, value: "" });
                      else {
                        setRunTarget(null);
                        void handleRun(rule);
                      }
                    }}>立即运行</MenuItem>
                    <MenuItem onClick={() => {
                      focusFilter.current = true;
                      setRunFilter({ id: rule.id, name: rule.name });
                      changeView("runs");
                    }}>查看日志</MenuItem>
                    <MenuSeparator />
                    <MenuItem danger disabled={busyId !== null} onClick={() => {
                      setRunTarget(null);
                      setDeleteId(rule.id);
                    }}>删除</MenuItem>
                  </DropdownMenu>
                </div>
              </div>
              {rule.description && <p className={styles.cardDesc}>{rule.description}</p>}
              <div className={styles.metaRow}>
                <span className={styles.pill}>{TRIGGER_LABELS[rule.triggerType]}</span>
                <span className={styles.pill}>{ACTION_LABELS[rule.actionType]}</span>
                {rule.triggerType === "event" && <span>{EVENT_PRESETS.find((preset) => preset.value === rule.filterDsl)?.label ?? (rule.filterSummary || "自定义规则")}</span>}
                {rule.triggerType === "schedule" && rule.cronExpr && <span>{SCHEDULE_PRESETS.find((preset) => preset.value === rule.cronExpr)?.label ?? rule.cronExpr}（UTC）</span>}
                <span>上次执行 {rule.lastRunAt ? formatRelativeTimeZh(rule.lastRunAt) : "从未运行"}</span>
              </div>

              {runTarget?.id === rule.id && (
                <form ref={registerInlineAction} className={styles.runTargetRow} onSubmit={(e) => {
                  e.preventDefault();
                  if (!busyId) void handleRun(rule, runTarget.value.trim());
                }}>
                  <input type="text" className={styles.targetInput} value={runTarget.value} autoFocus
                    placeholder="可选：目标页面 ID" aria-label={`规则 ${rule.name} 目标页面 ID`}
                    onChange={(e) => setRunTarget({ id: rule.id, value: e.target.value })} />
                  <Button type="submit" size="sm" disabled={busyId !== null}>{busyId === rule.id ? "执行中…" : "运行"}</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={dismissInlineAction}>取消</Button>
                </form>
              )}
              {deleteId === rule.id && (
                <div ref={registerInlineAction}>
                  <DialogFooter className={styles.inlineConfirm} hint={`删除规则「${rule.name}」？`}>
                    <Button type="button" size="sm" autoFocus disabled={busyId !== null} onClick={dismissInlineAction}>取消</Button>
                    <Button type="button" size="sm" variant="danger" disabled={busyId !== null} onClick={() => void handleDelete(rule)}>确认删除</Button>
                  </DialogFooter>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const runHistory = (
    <div className={styles.tabContent}>
      {runFilter && (
        <div className={styles.filterRow}>
          <Button type="button" ref={filterButton} className={styles.filterChip} size="sm" variant="ghost"
            aria-label={`清除「${runFilter.name}」筛选`} onClick={() => setRunFilter(null)}>
            {runFilter.name}<span aria-hidden="true">×</span>
          </Button>
        </div>
      )}
      {runError ? (
        <p className={styles.errorBox} role="alert">无法加载执行历史。</p>
      ) : !runData ? (
        <LoadingSkeleton label="正在加载执行历史…" />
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
  );

  return (
    <section className={styles.panel} role="region" aria-label="自动化规则">
      <div className={styles.body}>
        <SettingsPanelHeader title="自动化规则"
          description="内容变更、到达设定时间或手动触发时，自动执行指定动作。"
          actions={(
            <Button type="button" variant={showCreate && view === "rules" ? "ghost" : "secondary"} data-testid="automation-new-btn"
              aria-expanded={showCreate && view === "rules"} onClick={() => {
                setShowCreate(view !== "rules" || !showCreate);
                setView("rules");
              }}>
              {showCreate && view === "rules" ? "收起表单" : "+ 新建规则"}
            </Button>
          )}
        />

        <section className={styles.policy} aria-label="内置定时 Agent 派单">
          <div className={styles.policyRow}>
            <div>
              <h3 className={styles.policyTitle}>内置定时 Agent 派单</h3>
              <p className={styles.policyHint}>开启后，{WORKSPACE_LABEL}会按计划自动派发内置 Agent 任务。</p>
              {policy && !policy.canManage && <p className={styles.policyHint}>仅{WORKSPACE_LABEL}所有者可修改。</p>}
            </div>
            {policy && (
              <button type="button" className={sharedStyles.switchControl} role="switch" aria-label="内置定时 Agent 派单"
                aria-checked={policy.scheduledDispatchEnabled} disabled={policyBusy || !policy.canManage} onClick={() => void toggleScheduledDispatch()}>
                <span className={sharedStyles.switchTrack} aria-hidden="true" />
              </button>
            )}
          </div>
          {Boolean(policyReadError) && <p className={styles.errorBox} role="alert">无法读取定时派单状态。</p>}
          {policyWriteError && <p className={styles.errorBox} role="alert">{policyWriteError}</p>}
        </section>

        {notice && <div className={styles.notice} role="status">{notice}</div>}
        {(error || Boolean(ruleError)) && (
          <div className={styles.errorBox} role="alert">
            {error ?? (ruleError instanceof Error ? ruleError.message : "加载自动化规则失败")}
          </div>
        )}

        <Tabs aria-label="自动化规则与执行历史" value={view} onChange={changeView} options={[
          { value: "rules", label: `规则列表（${rules.length}）`, content: ruleList },
          { value: "runs", label: `执行历史（${runs.length}）`, content: view === "runs" ? runHistory : <></> },
        ]} />
      </div>
    </section>
  );
}
