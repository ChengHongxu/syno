import { Button, DialogFooter, Input, RadioGroup, Select, Tabs } from "@syno/ui";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { lazy, Suspense, useState, useEffect, useCallback, useRef, useSyncExternalStore } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { authHeaders, callOp } from "../lib/api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import type { PresenceEntry } from "../editor/EditorPane.tsx";
import { formatAgentDisplayName, TASK_STATUS_LABEL, type AgentTaskStatus, type AgentTaskView, agentDetailTab } from "./agent-tasks.ts";
import { AGENT_TRUST_LEVELS, DISPATCH_TASK_LABEL, formatPresenceStatus, formatPrincipalAccountStatus, formatRiskLevel, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { AppLink } from "../router/AppLink.tsx";
import { navigate, useRoute } from "../router/router.ts";
import { TagInput } from "../components/TagInput.tsx";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import styles from "./AgentPage.module.css";

const subscribeIdle = () => () => {};
const agentListBody = { kind: "agent" };

const AgentQuickStartModal = lazy(() => import("./AgentQuickStartModal.tsx"));

interface AgentQuota {
  maxWritesPerHour: number | null;
  maxWritesPerDay: number | null;
}

interface AgentView {
  id: string;
  kind: "agent";
  handle: string;
  displayName: string;
  agentKind: string | null;
  allowTags: string[] | null;
  denyTags?: string[];
  externalRef: string | null;
  ownerId: string;
  trustLevel: number;
  quota?: AgentQuota;
  writesLastHour?: number;
  writesLastDay?: number;
  status: string;
  createdAt: string;
}

interface Credential {
  id: string;
  kind?: string;
  label: string;
  oauthResource?: string | null;
  oauthScope?: string | null;
  oauthClientName?: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  active: boolean;
}

interface GrantView {
  id: string;
  subject: string;
  relation: string;
  object: string;
  objectType?: string;
  objectTitle?: string;
  expiresAt: string | null;
  grantedBy: string;
}

interface ChangeView {
  id: string;
  op: string;
  nodeId: string | null;
  sessionId: string | null;
  riskClass: number;
  createdAt: string;
}

interface SessionView {
  id: string;
  principalId: string;
  title: string;
  status: "open" | "closed" | "reverted" | "failed";
  errorMessage?: string | null;
  failedOp?: string | null;
  startedAt: string;
  closedAt: string | null;
}

interface TrustStatus {
  agentId?: string;
  spaceId?: string | null;
  trustLevel: number;
  autoExecuteL2: boolean;
  threshold: number;
  approvals: number;
  rejections: number;
  minApprovals: number;
  maxRejections: number;
  resetAt: string | null;
  consecutiveRejections?: number;
  frozenUntil?: string | null;
  freezeReason?: string | null;
}

interface AgentsFrozenState {
  workspaceId: string;
  agentsFrozen: boolean;
  frozenAt: string | null;
  frozenBy: string | null;
}

interface SpaceSummary {
  id: string;
  name: string;
}

const TRUST_STAGES = AGENT_TRUST_LEVELS.map((stage, value) => ({ ...stage, value }));

function trustStageFor(level: number) {
  return TRUST_STAGES[Math.min(level, TRUST_STAGES.length - 1)] ?? TRUST_STAGES[0]!;
}

function isTrustFrozen(status: TrustStatus) {
  return Boolean(status.frozenUntil && Date.parse(status.frozenUntil) > Date.now());
}

function isTrustBlocked(status: TrustStatus) {
  return !status.autoExecuteL2 && status.rejections >= status.maxRejections;
}

function TrustStagePicker({ value, label, disabled, onChange }: {
  value: number;
  label: string;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <div className={styles.trustStages}>
      <h3 className={styles.sectionTitle}>{label}</h3>
      <RadioGroup
        aria-label={label}
        disabled={disabled}
        value={String(trustStageFor(value).value)}
        onChange={(level) => onChange(Number(level))}
        options={TRUST_STAGES.map((stage) => ({
          value: String(stage.value),
          label: <span className={styles.trustStageText}><strong>{stage.label}</strong><span>{stage.summary}</span></span>,
        }))}
      />
      {value > 3 && <p className={styles.hint}>当前账号保留旧版手动高信任配置，适用 T3 审批规则。</p>}
    </div>
  );
}

interface Props {
  token: string;
  onOpenPermissions?: (agentId: string) => void;
  presence?: PresenceEntry[];
  agentRefreshKey?: number;
  onDispatchAgent: (agentId?: string) => void;
}


export default function AgentPage({
  token, onOpenPermissions, presence, agentRefreshKey = 0, onDispatchAgent,
}: Props) {
  const route = useRoute();
  const agentsRoute = route.kind === "agents" ? route : null;
  const listTab = agentsRoute?.view === "tasks" ? "tasks" : "agents";
  const agentId = agentsRoute?.agentId;
  const detailTab = agentDetailTab(agentsRoute?.tab);
  const view = agentId ? "detail" : agentsRoute?.view === "create" ? "create" : "list";
  const { data: agentData, error: agentError, refresh: refreshAgents } = useOpQuery<{ principals: AgentView[] }>(
    "principal.list", agentListBody, token,
  );
  const agents = agentData?.principals ?? [];
  const loading = !agentData && !agentError;
  const error = !agentData && agentError ? String(agentError instanceof Error ? agentError.message : agentError) : null;
  const loadAgents = () => refreshAgents({ fresh: true });
  const selected = agents.find((agent) => agent.id === agentId);
  const onlineById = new Map(presence?.filter((entry) => entry.kind === "agent").map((entry) => [entry.principalId, entry]));
  const enabledAgents = agents.filter((agent) => agent.status === "active");
  const onlineEnabledCount = enabledAgents.filter((agent) => onlineById.has(agent.id)).length;
  const freezeImpact = loading ? "正在读取已启用的 Agent 数量。"
    : error ? "暂时无法读取已启用的 Agent 数量。"
    : `当前共有 ${enabledAgents.length} 个已启用 Agent（${presence ? `其中 ${onlineEnabledCount} 个在线` : "在线数量暂不可用"}）。`;
  const [quickStartOpen, setQuickStartOpen] = useState(false);

  const [freezeState, setFreezeState] = useState<AgentsFrozenState | null>(null);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [freezeConfirmOpen, setFreezeConfirmOpen] = useState(false);
  const [freezeError, setFreezeError] = useState<string | null>(null);

  const [taskWriteError, setTaskWriteError] = useState<string | null>(null);
  const [taskStatusFilter, setTaskStatusFilter] = useState<AgentTaskStatus | "all">("all");
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);
  const showTasks = view === "list" && listTab === "tasks";
  const taskQuery = getOpQuery<{ tasks: AgentTaskView[] }>(
    "agent.listTasks", { ...(taskStatusFilter !== "all" ? { status: taskStatusFilter } : {}), limit: 50 }, token,
  );
  const { data: taskData, error: taskReadError, loading: tasksLoading } = useSyncExternalStore(
    showTasks ? taskQuery.subscribe : subscribeIdle, taskQuery.getSnapshot,
  );
  const tasks = taskData?.tasks ?? [];
  const tasksError = taskWriteError ?? (taskReadError instanceof Error ? taskReadError.message : taskReadError ? "加载任务队列失败" : null);
  const previousRefreshKey = useRef(agentRefreshKey);

  const loadFreezeState = useCallback(async () => {
    try {
      const data = await callOp<AgentsFrozenState>("workspace.getAgentsFrozen", {}, token);
      setFreezeState(data);
    } catch {
      // 无权限读取时保持静默
    }
  }, [token]);

  useEffect(() => {
    void loadFreezeState();
  }, [loadFreezeState]);

  useEffect(() => {
    if (previousRefreshKey.current === agentRefreshKey) return;
    previousRefreshKey.current = agentRefreshKey;
    void refreshAgents({ fresh: true });
    void taskQuery.refresh({ fresh: true });
  }, [agentRefreshKey, refreshAgents, taskQuery]);

  async function applyGlobalFreeze(frozen: boolean, reason?: string) {
    if (freezeBusy) return;
    setFreezeBusy(true);
    setFreezeError(null);
    try {
      const next = await callOp<AgentsFrozenState>(
        "workspace.setAgentsFrozen",
        { frozen, ...(reason?.trim() ? { reason: reason.trim() } : {}) },
        token,
      );
      setFreezeState(next);
    } catch (e) {
      setFreezeError(e instanceof Error ? e.message : "切换全局急停状态失败");
    } finally {
      setFreezeBusy(false);
    }
  }

  async function cancelTask(taskId: string) {
    if (updatingTaskId) return;
    setUpdatingTaskId(taskId);
    setTaskWriteError(null);
    try {
      const res = await callOp<{ task: AgentTaskView }>(
        "agent.updateTask",
        { taskId, status: "cancelled" },
        token,
      );
      taskQuery.updateData((current) => ({ tasks: (current?.tasks ?? []).map((task) => task.id === taskId ? res.task : task) }));
    } catch (e) {
      setTaskWriteError(e instanceof Error ? e.message : "取消任务失败");
    } finally {
      setUpdatingTaskId(null);
    }
  }

  function openDetail(agent: AgentView) {
    navigate({ kind: "agents", agentId: agent.id });
  }

  function backToList() {
    navigate({ kind: "agents" });
  }

  return (
    <section className={styles.panel} aria-label="Agent 管理">
      {view !== "list" && (
        <div className={styles.breadcrumb}>
          <Button type="button" variant="ghost" size="sm" onClick={backToList}>← 返回</Button>
        </div>
      )}
      <header className={styles.header}>
        <h2 className={styles.title}>
          {view === "list" && "Agents"}
          {view === "create" && "新建 Agent"}
          {view === "detail" && (selected ? formatAgentDisplayName(selected.displayName, selected.trustLevel) : "Agent 详情")}
        </h2>
        {view === "detail" && selected && <TrustBadge level={selected.trustLevel} />}
        <div className={styles.headerActions}>
          {view === "list" && (
            <>
              <Button type="button" size="sm" variant="primary" onClick={() => onDispatchAgent()}>{DISPATCH_TASK_LABEL}</Button>
              <button
                type="button"
                className={styles.createBtn}
                onClick={() => setQuickStartOpen(true)}
              >
                快速接入向导
              </button>
              <button
                type="button"
                className={styles.createBtn}
                onClick={() => navigate({ kind: "agents", view: "create" })}
              >
                + 新建 Agent
              </button>
              {freezeState?.agentsFrozen === false && (
                <Button type="button" size="sm" variant="danger" className={styles.freezeBtn} disabled={freezeBusy}
                  data-testid="agent-freeze-toggle-btn" onClick={() => setFreezeConfirmOpen(true)}>
                  {freezeBusy ? "处理中…" : "全局急停"}
                </Button>
              )}
            </>
          )}
          {selected && view === "detail" && (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={selected.status !== "active"}
              onClick={() => onDispatchAgent(selected.id)}
            >
              {DISPATCH_TASK_LABEL}
            </Button>
          )}
        </div>
      </header>

      {(freezeState?.agentsFrozen || freezeError) && (
        <div className={styles.freezeBanner} data-testid="agent-freeze-banner">
          {freezeState?.agentsFrozen && (
            <>
              <div className={styles.freezeBannerText} role="status">
                <strong className={styles.freezeBannerTitle}>全局急停已冻结所有 Agent 写入</strong>
                {freezeState.frozenAt && (
                  <span className={styles.freezeBannerSub}>
                    冻结于 {new Date(freezeState.frozenAt).toLocaleString("zh-CN")}
                  </span>
                )}
              </div>
              <button
                type="button"
                className={styles.unfreezeBtn}
                disabled={freezeBusy}
                data-testid="agent-freeze-toggle-btn"
                onClick={() => void applyGlobalFreeze(false)}
              >
                {freezeBusy ? "处理中…" : "解除全局急停"}
              </button>
            </>
          )}
          {freezeError && <p className={styles.freezeBannerError} role="alert">{freezeError}</p>}
        </div>
      )}

      {view === "list" && (
        <div className={styles.subTabs} role="tablist" aria-label="Agent 视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={listTab === "agents"}
            className={styles.subTab}
            data-active={listTab === "agents" ? "true" : undefined}
            data-testid="agent-tab-agents"
            onClick={backToList}
          >
            Agent 列表（{agents.length}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={listTab === "tasks"}
            className={styles.subTab}
            data-active={listTab === "tasks" ? "true" : undefined}
            data-testid="agent-tab-tasks"
            onClick={() => navigate({ kind: "agents", view: "tasks" })}
          >
            任务队列{tasks.length > 0 ? `（${tasks.length}）` : ""}
          </button>
        </div>
      )}

      <div
        className={styles.body}
        onFocusCapture={(event) => {
          event.target.closest(".select-pop")?.scrollIntoView({ block: "nearest" });
        }}
      >
        {view === "list" && listTab === "agents" && (
          <AgentList
            agents={agents}
            onlineById={onlineById}
            loading={loading}
            error={error}
            onRetry={loadAgents}
            onSelect={openDetail}
          />
        )}
        {view === "list" && listTab === "tasks" && (
          <AgentTaskQueue
            tasks={tasks}
            loading={tasksLoading}
            pending={!taskData && !taskReadError}
            error={tasksError}
            statusFilter={taskStatusFilter}
            updatingTaskId={updatingTaskId}
            onChangeFilter={(status) => { setTaskWriteError(null); setTaskStatusFilter(status); }}
            onRefresh={() => { setTaskWriteError(null); void taskQuery.refresh({ fresh: true }); }}
            onCancelTask={(id) => void cancelTask(id)}
          />
        )}
        {view === "create" && (
          <CreateAgentForm
            token={token}
            onCreated={(agent) => {
              getOpQuery<{ principals: AgentView[] }>("principal.list", agentListBody, token).updateData((current) => ({
                principals: [agent, ...(current?.principals ?? []).filter((item) => item.id !== agent.id)],
              }));
              openDetail(agent);
            }}
            onCancel={backToList}
          />
        )}
        {view === "detail" && !selected && (
          loading ? <LoadingSkeleton variant="lines" label="正在加载 Agent…" />
            : <p className={styles.state} role={error ? "alert" : "status"}>{error ?? "找不到此 Agent"}</p>
        )}
        {view === "detail" && selected && (
          <AgentDetail
            key={selected.id}
            agent={selected}
            presence={onlineById.get(selected.id)}
            tab={detailTab}
            onTabChange={(tab) => navigate({ kind: "agents", agentId: selected.id, tab: tab === "overview" ? undefined : tab })}
            token={token}
            onOpenPermissions={onOpenPermissions}
            onUpdated={(updated) => {
              getOpQuery<{ principals: AgentView[] }>("principal.list", agentListBody, token).updateData((current) => ({
                principals: (current?.principals ?? agents).map((agent) => agent.id === updated.id ? {
                  ...updated,
                  writesLastHour: updated.writesLastHour ?? agent.writesLastHour,
                  writesLastDay: updated.writesLastDay ?? agent.writesLastDay,
                } : agent),
              }));
            }}
          />
        )}
      </div>
      <ConfirmDialog
        open={freezeConfirmOpen}
        title="确认全局急停冻结所有 Agent"
        message={`${freezeImpact}\n开启后，当前工作区内所有 Agent 的一切写操作（含提案提交）将被立即拦截拒绝。\n人类成员的编辑与审批不受影响，可随时解除冻结。`}
        confirmLabel="立即全局冻结"
        danger
        prompt={{
          label: "急停原因（可选，记入审计日志）",
          placeholder: "例如：发现异常批量写入，紧急止损…",
        }}
        onCancel={() => setFreezeConfirmOpen(false)}
        onConfirm={(reason) => {
          setFreezeConfirmOpen(false);
          void applyGlobalFreeze(true, reason);
        }}
      />
      {quickStartOpen && (
        <Suspense fallback={null}>
          <AgentQuickStartModal
            open={quickStartOpen}
            token={token}
            onClose={() => setQuickStartOpen(false)}
            onAgentCreated={() => { void loadAgents(); }}
          />
        </Suspense>
      )}
    </section>
  );

}

/* ── List ─────────────────────────────────────────────────────── */

function AgentList({
  agents, onlineById, loading, error, onRetry, onSelect,
}: {
  agents: AgentView[];
  onlineById: ReadonlyMap<string, PresenceEntry>;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onSelect: (a: AgentView) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "online" | "active" | "suspended">("all");
  const visibleAgents = agents.filter((agent) => (
    `${agent.displayName} @${agent.handle} ${agent.agentKind ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()) &&
    (filter === "all" || (filter === "online" ? onlineById.has(agent.id) : agent.status === filter))
  ));

  return (
    <div className={styles.listWrap}>
      {loading && <LoadingSkeleton variant="cards" label="正在加载 Agent 列表…" />}
      {!loading && error && (
        <div className={styles.state}>
          <p className={styles.errorText}>{error}</p>
          <button type="button" className={styles.mcpActionBtn} onClick={onRetry}>重试</button>
        </div>
      )}
      {!loading && !error && agents.length === 0 && (
        <div className={styles.empty}>
          <p>还没有 Agent</p>
          <p className={styles.emptyHint}>点击「新建 Agent」创建第一个协作助手。</p>
        </div>
      )}
      {!loading && !error && agents.length > 0 && (
        <>
          <div className={styles.agentFilters}>
            <Input type="search" aria-label="搜索 Agent" placeholder="搜索 Agent…" value={query} onChange={(event) => setQuery(event.target.value)} />
            <Tabs aria-label="Agent 状态筛选" value={filter} onChange={setFilter} options={[
              { value: "all", label: "全部" }, { value: "online", label: "在线" },
              { value: "active", label: formatPrincipalAccountStatus("active") },
              { value: "suspended", label: formatPrincipalAccountStatus("suspended") },
            ]} />
          </div>
          {visibleAgents.length === 0 && <p className={styles.state}>没有匹配的 Agent</p>}
          <ul className={styles.agentList}>
            {visibleAgents.map((a) => {
              const online = onlineById.get(a.id);
              return (
                <li key={a.id} className={styles.agentRow}>
                  <button type="button" className={styles.agentItem} onClick={() => onSelect(a)}>
                    <span className={styles.agentAvatar} aria-hidden>{initial(a.displayName)}</span>
                    <span className={styles.agentMeta}>
                      <span className={styles.agentName}>{formatAgentDisplayName(a.displayName, a.trustLevel)}</span>
                      <span className={styles.agentHandle}>
                        @{a.handle}{a.agentKind ? ` · ${a.agentKind}` : ""}
                      </span>
                    </span>
                    <span className={styles.chevron} aria-hidden>›</span>
                  </button>
                  <div className={styles.agentSummary}>
                    <StatusBadge status={a.status} />
                    <PresenceBadge entry={online} />
                    <span className={styles.hint} title={trustStageFor(a.trustLevel).summary}>
                      {trustStageFor(a.trustLevel).label}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function AgentConnection({ disclosureRef }: { disclosureRef: React.Ref<HTMLDetailsElement> }) {
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [mcpEndpoint, setMcpEndpoint] = useState(`${window.location.origin}/mcp`);

  useEffect(() => {
    fetch("/.well-known/oauth-protected-resource")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { resource?: string } | null) => {
        if (d?.resource) setMcpEndpoint(d.resource);
      })
      .catch(() => {});
  }, []);

  async function copyMcpUrl() {
    try {
      await navigator.clipboard.writeText(mcpEndpoint);
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  }

  return (
      <details ref={disclosureRef}>
        <summary className={styles.disclosureSummary}>连接指引与配置片段</summary>
        <div className={styles.mcpDisclosureBody}>
          <p className={styles.oauthCardDesc}>
            在支持远程 MCP 的外部客户端（如 Claude Code / Cursor）中填入下方服务地址，即可通过浏览器授权并自动签发短时效访问令牌。
          </p>
          <div className={styles.oauthEndpointRow}>
            <code className={styles.oauthEndpointCode}>{mcpEndpoint}</code>
            <button type="button" className={styles.mcpActionBtn} onClick={copyMcpUrl}>
              {copiedMcp ? "已复制" : "复制地址"}
            </button>
          </div>
          <p className={styles.mcpTechMeta}>
            协议支持：OAuth 2.1 · 动态客户端注册（DCR）· PKCE S256 · 15 分钟短时效令牌
          </p>
        </div>
      </details>
  );
}

/* ── Task Queue ───────────────────────────────────────────────── */

const TASK_FILTER_OPTIONS: ReadonlyArray<{ value: AgentTaskStatus | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "queued", label: "排队中" },
  { value: "running", label: "执行中" },
  { value: "input_required", label: "待输入" },
  { value: "completed", label: "已完成" },
  { value: "failed", label: "已失败" },
];

function AgentTaskQueue({
  tasks,
  loading,
  pending,
  error,
  statusFilter,
  updatingTaskId,
  onChangeFilter,
  onRefresh,
  onCancelTask,
}: {
  tasks: AgentTaskView[];
  loading: boolean;
  pending: boolean;
  error: string | null;
  statusFilter: AgentTaskStatus | "all";
  updatingTaskId: string | null;
  onChangeFilter: (next: AgentTaskStatus | "all") => void;
  onRefresh: () => void;
  onCancelTask: (taskId: string) => void;
}) {
  return (
    <div className={styles.listWrap} data-testid="agent-task-queue">
      <div className={styles.taskToolbar}>
        <div className={styles.taskFilters} role="tablist" aria-label="任务状态筛选">
          {TASK_FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={statusFilter === opt.value}
              className={styles.taskFilterChip}
              data-active={statusFilter === opt.value ? "true" : undefined}
              onClick={() => onChangeFilter(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className={styles.taskActions}>
          <Button type="button" size="sm" variant="secondary" disabled={loading} onClick={onRefresh}>
            {loading ? "刷新中…" : "刷新"}
          </Button>
        </div>
      </div>

      <p className={styles.queueDescription}>
        此处展示手动或自动化派发的任务。Agent 自主会话的异常告警见 <AppLink to={{ kind: "inbox", category: "failures" }}>收件箱 → 异常执行</AppLink>。
      </p>
      {error && <p className={styles.errorText}>{error}</p>}

      {pending ? (
        <LoadingSkeleton label="正在加载任务队列…" />
      ) : tasks.length === 0 ? (
        <div className={styles.empty}>
          <p>暂无符合条件的 Agent 任务</p>
        </div>
      ) : (
        <ul className={styles.taskList}>
          {tasks.map((t) => {
            const canCancel =
              t.status === "queued" || t.status === "running" || t.status === "input_required";
            const pct =
              typeof t.progressPercent === "number"
                ? Math.max(0, Math.min(100, t.progressPercent))
                : null;
            return (
              <li key={t.id} className={styles.taskCard} data-testid={`agent-task-${t.id}`}>
                <div className={styles.taskCardHead}>
                  <div className={styles.taskTitleRow}>
                    <span className={styles.taskTitle}>{t.title}</span>
                    <span className={styles.taskStatusBadge} data-status={t.status}>
                      {TASK_STATUS_LABEL[t.status] ?? t.status}
                    </span>
                    {t.delegationDepth > 0 && (
                      <span
                        className={styles.delegationBadge}
                        data-testid="task-delegation-badge"
                        title={`由 ${t.delegatedByName} 发起子任务（第 ${t.delegationDepth} 层）`}
                      >
                        子任务 · 第 {t.delegationDepth} 层
                      </span>
                    )}
                  </div>
                  {canCancel && (
                    <button
                      type="button"
                      className={styles.revokeBtn}
                      disabled={updatingTaskId === t.id}
                      onClick={() => onCancelTask(t.id)}
                    >
                      {updatingTaskId === t.id ? "取消中…" : "取消"}
                    </button>
                  )}
                </div>

                <p className={styles.taskMetaLine}>
                  <span>受托：{t.assigneeName} (@{t.assigneeHandle})</span>
                  <span>· 派发人：{t.delegatedByName}</span>
                  {t.nodeId ? (
                    <AppLink to={{ kind: "shortPage", nodeId: t.nodeId }}>打开任务文档 ↗</AppLink>
                  ) : <span>· {t.spaceId ? "空间任务" : "全局任务"}</span>}
                  <span>· {formatRelativeTimeZh(t.updatedAt)}</span>
                  <code className={styles.grantId}>#{t.id.slice(-6)}</code>
                </p>

                {(pct !== null || t.progressMessage) && (
                  <div className={styles.taskProgressWrap}>
                    {pct !== null && (
                      <div className={styles.taskProgressRow}>
                        <div className={styles.ladderBar} style={{ flex: 1 }}>
                          <div
                            className={styles.ladderFill}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className={styles.taskProgressPct}>{pct}%</span>
                      </div>
                    )}
                    {t.progressMessage && (
                      <span className={styles.taskProgressMsg}>{t.progressMessage}</span>
                    )}
                  </div>
                )}

                {t.resultSummary && (
                  <p className={styles.taskResultSummary}>结果：{t.resultSummary}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* ── Detail ───────────────────────────────────────────────────── */

function AgentDetail({
  agent, presence, tab, onTabChange, token, onUpdated, onOpenPermissions,
}: {
  agent: AgentView;
  presence?: PresenceEntry;
  tab: ReturnType<typeof agentDetailTab>;
  onTabChange: (tab: ReturnType<typeof agentDetailTab>) => void;
  token: string;
  onUpdated: (a: AgentView) => void;
  onOpenPermissions?: (agentId: string) => void;
}) {
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [grants, setGrants] = useState<GrantView[]>([]);
  const [changes, setChanges] = useState<ChangeView[]>([]);
  const [showCredentialForm, setShowCredentialForm] = useState(false);
  const [creatingCred, setCreatingCred] = useState(false);
  const [credLabel, setCredLabel] = useState("");
  const [credExpiry, setCredExpiry] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copiedNewToken, setCopiedNewToken] = useState(false);
  const connectionInstructions = useRef<HTMLDetailsElement>(null);
  const copyTokenButton = useRef<HTMLButtonElement>(null);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => Promise<void> | void;
  } | null>(null);
  const [updatingTrust, setUpdatingTrust] = useState(false);
  const [trustDraft, setTrustDraft] = useState(agent.trustLevel);
  const [quotaHourDraft, setQuotaHourDraft] = useState(
    agent.quota?.maxWritesPerHour ? String(agent.quota.maxWritesPerHour) : "",
  );
  const [quotaDayDraft, setQuotaDayDraft] = useState(
    agent.quota?.maxWritesPerDay ? String(agent.quota.maxWritesPerDay) : "",
  );
  const [savingQuota, setSavingQuota] = useState(false);
  const [quotaSaved, setQuotaSaved] = useState(false);
  const quotaDisclosure = useRef<HTMLDetailsElement>(null);
  const [undoingSession, setUndoingSession] = useState<string | null>(null);
  const [trustStatus, setTrustStatus] = useState<TrustStatus | null>(null);
  const [spaceTrustRows, setSpaceTrustRows] = useState<
    Array<{ space: SpaceSummary; status: TrustStatus }>
  >([]);
  const [resettingTrustKey, setResettingTrustKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (tab === "trust") {
      void loadGrants();
      void loadTrustStatus();
      void loadSpaceTrustStatuses();
    } else if (tab === "credentials") {
      void loadCredentials();
    } else if (tab === "activity") {
      void loadSessions();
      void loadChanges();
    }
  }, [agent.id, tab, token]);

  useEffect(() => {
    if (tab !== "credentials" || !newToken) return;
    if (connectionInstructions.current) connectionInstructions.current.open = true;
    copyTokenButton.current?.focus();
  }, [tab, newToken]);

  useEffect(() => {
    setTrustDraft(agent.trustLevel);
    setQuotaHourDraft(agent.quota?.maxWritesPerHour ? String(agent.quota.maxWritesPerHour) : "");
    setQuotaDayDraft(agent.quota?.maxWritesPerDay ? String(agent.quota.maxWritesPerDay) : "");
  }, [agent.trustLevel, agent.quota?.maxWritesPerHour, agent.quota?.maxWritesPerDay]);

  async function loadTrustStatus() {
    try {
      const data = await callOp<{ status: TrustStatus }>(
        "agent.trustStatus",
        { agentId: agent.id },
        token,
      );
      setTrustStatus(data.status);
    } catch { /* skip */ }
  }

  async function loadSpaceTrustStatuses() {
    try {
      const spRes = await callOp<{ spaces: SpaceSummary[] }>("space.list", {}, token);
      const spaces = Array.isArray(spRes.spaces) ? spRes.spaces : [];
      if (spaces.length === 0) {
        setSpaceTrustRows([]);
        return;
      }
      const results = await Promise.allSettled(
        spaces.map(async (space) => {
          const data = await callOp<{ status: TrustStatus }>(
            "agent.trustStatus",
            { agentId: agent.id, spaceId: space.id },
            token,
          );
          return { space, status: data.status };
        }),
      );
      const okRows: Array<{ space: SpaceSummary; status: TrustStatus }> = [];
      for (const r of results) {
        if (r.status === "fulfilled") okRows.push(r.value);
      }
      setSpaceTrustRows(okRows);
    } catch {
      /* skip */
    }
  }

  async function handleResetTrust(spaceId?: string) {
    const key = spaceId ?? "__global__";
    if (resettingTrustKey || updatingTrust) return;
    setResettingTrustKey(key);
    setError(null);
    try {
      await callOp(
        "agent.resetTrust",
        {
          agentId: agent.id,
          ...(spaceId ? { spaceId } : {}),
          unfreeze: true,
        },
        token,
      );
      await Promise.all([loadTrustStatus(), loadSpaceTrustStatuses(), loadChanges()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "重置信任状态失败");
    } finally {
      setResettingTrustKey(null);
    }
  }

  async function handleSpaceTrustLevelChange(spaceId: string, nextLevel: number) {
    if (resettingTrustKey || updatingTrust) return;
    setResettingTrustKey(`lvl:${spaceId}`);
    setError(null);
    try {
      await callOp(
        "agent.update",
        { agentId: agent.id, spaceId, trustLevel: nextLevel },
        token,
      );
      await Promise.all([loadSpaceTrustStatuses(), loadChanges()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新空间信任等级失败");
    } finally {
      setResettingTrustKey(null);
    }
  }

  async function loadCredentials() {
    try {
      const res = await fetch(`/api/credentials?agentId=${agent.id}`, {
        credentials: "include",
        headers: authHeaders(token),
      });
      if (res.status === 403) {
        setCredentials([]);
        setCredentialsError("你没有权限查看此 Agent 的凭据。");
        return;
      }
      if (!res.ok) throw new Error();
      const data = await res.json() as { credentials?: Credential[] };
      if (!Array.isArray(data?.credentials)) throw new Error();
      setCredentials(data.credentials);
      setCredentialsError(null);
    } catch {
      setCredentials([]);
      setCredentialsError("加载凭据失败，请稍后重试。");
    }
  }

  async function loadSessions() {
    try {
      const data = await callOp<{ sessions: SessionView[] }>(
        "session.list",
        { principalId: agent.id, limit: 10 },
        token,
      );
      setSessions(data.sessions);
    } catch { /* skip */ }
  }

  async function loadGrants() {
    try {
      const data = await callOp<{ grants: GrantView[] }>(
        "grant.list",
        { subject: `principal:${agent.id}` },
        token,
      );
      setGrants(data.grants);
    } catch { /* skip */ }
  }

  async function loadChanges() {
    try {
      const data = await callOp<{ changes: ChangeView[] }>(
        "change.list",
        { principalId: agent.id, limit: 20 },
        token,
      );
      setChanges(data.changes);
    } catch { /* skip */ }
  }

  async function createCredential(e: React.FormEvent) {
    e.preventDefault();
    if (creatingCred) return;
    setCreatingCred(true);
    setError(null);
    try {
      const res = await fetch("/api/credentials", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders(token) },
        body: JSON.stringify({
          agentId: agent.id,
          label: credLabel || `凭据 ${new Date().toLocaleDateString("zh-CN")}`,
          expiresInHours: credExpiry ? Number(credExpiry) * 24 : undefined,
        }),
      });
      const data = await res.json() as { token?: string; error?: { message: string } };
      if (!res.ok || !data.token) throw new Error(data.error?.message ?? "创建失败");
      setNewToken(data.token);
      setCopiedNewToken(false);
      setShowCredentialForm(false);
      setCredLabel("");
      setCredExpiry("");
      await loadCredentials();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingCred(false);
    }
  }

  function revokeCredential(credId: string) {
    setConfirmState({
      title: "吊销凭据",
      message: "确认吊销此凭据？吊销后立即失效。",
      confirmLabel: "吊销",
      danger: true,
      onConfirm: async () => {
        try {
          await fetch(`/api/credentials/${credId}`, {
            method: "DELETE",
            credentials: "include",
            headers: authHeaders(token),
          });
          await loadCredentials();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  }

  async function saveTrustLevel() {
    if (trustDraft === agent.trustLevel || updatingTrust || resettingTrustKey) return;
    setUpdatingTrust(true);
    setError(null);
    try {
      const data = await callOp<{ agent: AgentView }>("agent.update", {
        agentId: agent.id,
        trustLevel: trustDraft,
      }, token);
      onUpdated(data.agent);
      await loadTrustStatus();
      await loadSpaceTrustStatuses();
      await loadChanges();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setTrustDraft(agent.trustLevel);
    } finally {
      setUpdatingTrust(false);
    }
  }

  function demoteToZero() {
    setConfirmState({
      title: "降级到 T0",
      message: `确认把 @${agent.handle} 降级到 T0？\n此后所有中风险及高风险操作都需人工审批，信任阶梯的批准计数从零开始。`,
      confirmLabel: "降级到 T0",
      danger: true,
      onConfirm: async () => {
        setUpdatingTrust(true);
        setError(null);
        try {
          const data = await callOp<{ agent: AgentView }>("agent.update", {
            agentId: agent.id,
            trustLevel: 0,
          }, token);
          onUpdated(data.agent);
          setTrustDraft(0);
          await loadTrustStatus();
          await loadSpaceTrustStatuses();
          await loadChanges();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setUpdatingTrust(false);
        }
      },
    });
  }

  function toggleStatus() {
    const next = agent.status === "active" ? "suspended" : "active";
    const actionLabel = next === "suspended" ? "暂停" : "恢复";
    setConfirmState({
      title: `${actionLabel} Agent`,
      message: `确认${actionLabel} Agent @${agent.handle}？`,
      confirmLabel: actionLabel,
      danger: next === "suspended",
      onConfirm: async () => {
        try {
          const data = await callOp<{ agent: AgentView }>("agent.update", {
            agentId: agent.id,
            status: next,
          }, token);
          onUpdated(data.agent);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  }

  function undoSession(sessionId: string) {
    setConfirmState({
      title: "撤销整个会话",
      message: "确认撤销整个会话？所有可逆变更将被回滚。",
      confirmLabel: "撤销会话",
      danger: true,
      onConfirm: async () => {
        setUndoingSession(sessionId);
        setError(null);
        try {
          await callOp("session.undo", { sessionId }, token);
          await loadSessions();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setUndoingSession(null);
        }
      },
    });
  }

  const overviewPanel = (
    <>
        <section className={styles.section}>
          <div className={styles.sectionHeadRow}>
            <h3 className={styles.sectionTitle}>基本信息</h3>
            {agent.status !== "revoked" && (
              <Button type="button" size="sm" variant="ghost" onClick={toggleStatus}>
                {agent.status === "active" ? "暂停 Agent" : "恢复 Agent"}
              </Button>
            )}
          </div>
          <dl className={styles.meta}>
            <dt>标识</dt><dd>@{agent.handle}</dd>
            <dt>类型</dt><dd>{agent.agentKind ?? "—"}</dd>
            <dt>账号状态</dt><dd><StatusBadge status={agent.status} /></dd>
            <dt>实时状态</dt><dd><PresenceBadge entry={presence} /></dd>
            <dt>创建时间</dt><dd>{agent.createdAt ? new Date(agent.createdAt).toLocaleString("zh-CN") : "—"}</dd>
          </dl>
        </section>

        <AgentScopeSettings key={agent.id} agent={agent} token={token} onUpdated={onUpdated} />

        <section className={styles.section} aria-label="操作配额">
          <details ref={quotaDisclosure} onToggle={(event) => {
            if (event.currentTarget.open) setQuotaSaved(false);
          }}>
            <summary className={styles.disclosureSummary}>
              <span className={styles.disclosureText}>
                <strong>操作配额（防失控限流）</strong>
                <span className={styles.disclosureMeta}>
                  近 1 小时 {agent.writesLastHour ?? 0} / {agent.quota?.maxWritesPerHour ?? "不限"} 次 · 近 24 小时 {agent.writesLastDay ?? 0} / {agent.quota?.maxWritesPerDay ?? "不限"} 次
                </span>
              </span>
              <span className={styles.disclosureEdit} aria-hidden="true">编辑</span>
            </summary>
            <form className={styles.disclosureBody} onSubmit={async (event) => {
              event.preventDefault();
              if (savingQuota) return;
              setSavingQuota(true);
              setError(null);
              try {
                const data = await callOp<{ agent: AgentView }>("agent.update", {
                  agentId: agent.id,
                  quota: {
                    maxWritesPerHour: quotaHourDraft ? Number(quotaHourDraft) : null,
                    maxWritesPerDay: quotaDayDraft ? Number(quotaDayDraft) : null,
                  },
                }, token);
                onUpdated(data.agent);
                setQuotaSaved(true);
                if (quotaDisclosure.current?.open) {
                  quotaDisclosure.current.open = false;
                  quotaDisclosure.current.querySelector("summary")?.focus();
                }
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setSavingQuota(false);
              }
            }}>
              <div className={styles.quotaPresets}>
                <button
                  type="button"
                  className={styles.quotaPresetBtn}
                  onClick={() => {
                    setQuotaHourDraft("");
                    setQuotaDayDraft("");
                  }}
                >
                  不限制
                </button>
                <button
                  type="button"
                  className={styles.quotaPresetBtn}
                  onClick={() => {
                    setQuotaHourDraft("60");
                    setQuotaDayDraft("300");
                  }}
                >
                  标准（60/时 · 300/天）
                </button>
                <button
                  type="button"
                  className={styles.quotaPresetBtn}
                  onClick={() => {
                    setQuotaHourDraft("15");
                    setQuotaDayDraft("60");
                  }}
                >
                  严格（15/时 · 60/天）
                </button>
              </div>
              <div className={styles.quotaInputsGrid}>
                <Input label="每小时写操作上限" type="number" min={1} placeholder="留空表示不限制"
                  value={quotaHourDraft} onChange={(e) => setQuotaHourDraft(e.target.value)} />
                <Input label="每日写操作上限" type="number" min={1} placeholder="留空表示不限制"
                  value={quotaDayDraft} onChange={(e) => setQuotaDayDraft(e.target.value)} />
              </div>
              <DialogFooter>
                <Button type="submit" variant="secondary" size="sm" disabled={savingQuota}>
                  {savingQuota ? "保存配额中…" : "保存操作配额"}
                </Button>
              </DialogFooter>
            </form>
          </details>
          {quotaSaved && <p className={styles.hint} role="status">已保存操作配额。</p>}
        </section>
    </>
  );

  const globalFrozen = trustStatus !== null && isTrustFrozen(trustStatus);
  const globalBlocked = trustStatus !== null && isTrustBlocked(trustStatus);
  const frozenSpaces = spaceTrustRows.filter(({ status }) => isTrustFrozen(status));
  const customSpaces = spaceTrustRows.filter(({ status }) => !isTrustFrozen(status) && status.trustLevel !== agent.trustLevel);
  const ordinarySpaces = spaceTrustRows.filter(({ status }) => !isTrustFrozen(status) && status.trustLevel === agent.trustLevel);

  function renderSpaceTrustRow({ space, status }: (typeof spaceTrustRows)[number]) {
    const frozen = isTrustFrozen(status);
    const blocked = isTrustBlocked(status);
    const disabled = resettingTrustKey !== null || updatingTrust;
    const resetLabel = resettingTrustKey === space.id ? "处理中…" : frozen ? "解除熔断" : "重置信任";
    return (
      <li key={space.id} className={styles.spaceTrustRow} data-frozen={frozen || undefined}>
        <details>
          <summary className={styles.disclosureSummary}>
            <span className={styles.spaceTrustNameRow}>
              <strong>{space.name}</strong>
              <TrustBadge level={status.trustLevel} />
              {frozen && (
                <span className={styles.circuitBreakerBadge} data-testid="space-circuit-breaker-badge">
                  熔断冻结中
                </span>
              )}
            </span>
            <span className={styles.disclosureEdit} aria-hidden="true">编辑</span>
          </summary>
          <div className={styles.disclosureBody}>
            <p className={styles.spaceTrustStats}>
              批准 {status.approvals} / {status.minApprovals} 次 · 驳回 {status.rejections} 次
              {!!status.consecutiveRejections && ` · 连续驳回 ${status.consecutiveRejections} 次`}
              {status.autoExecuteL2 && !frozen && " · 已获自动执行资格"}
            </p>
            <div className={styles.spaceTrustControls}>
              <Select
                label={`${space.name} 信任等级`}
                size="sm"
                value={String(status.trustLevel)}
                disabled={disabled}
                options={[
                  ...(status.trustLevel > 3 ? [{ value: String(status.trustLevel), label: "T3 自主代理（旧版手动配置）", disabled: true }] : []),
                  ...TRUST_STAGES.map((stage) => ({ value: String(stage.value), label: stage.label })),
                ]}
                onChange={(value) => void handleSpaceTrustLevelChange(space.id, Number(value))}
              />
              {!frozen && !blocked && (
                <Button type="button" variant="ghost" size="sm" disabled={disabled}
                  data-testid={`reset-space-trust-${space.id}`} onClick={() => void handleResetTrust(space.id)}>
                  {resetLabel}
                </Button>
              )}
            </div>
          </div>
        </details>
        {(frozen || blocked) && (
          <div className={styles.trustRecovery}>
            <span>
              {frozen
                ? `${status.freezeReason ?? "连续驳回触发空间熔断"} · 冻结至 ${new Date(status.frozenUntil!).toLocaleString("zh-CN")}`
                : `已达 ${status.maxRejections} 次驳回，自动升级已暂停。`}
            </span>
            <Button type="button" variant="secondary" size="sm" disabled={disabled}
              data-testid={`reset-space-trust-${space.id}`} onClick={() => void handleResetTrust(space.id)}>
              {resetLabel}
            </Button>
          </div>
        )}
      </li>
    );
  }

  const trustPanel = (
    <>
        <section className={styles.section}>
          <TrustStagePicker value={trustDraft} label="信任等级" disabled={updatingTrust || resettingTrustKey !== null} onChange={setTrustDraft} />
          {trustStatus && (
            <p className={styles.hint}>
              {trustDraft >= trustStatus.threshold ? "已授权的协同写入可自动执行" : "协同写入需人工审批"}，高风险操作始终需要审批。
            </p>
          )}
          {trustStatus && (
            <div className={styles.ladder}>
              {trustStatus.autoExecuteL2 ? (
                <p className={styles.ladderLine}>已获自动执行资格</p>
              ) : (
                <>
                  <div className={styles.ladderBar}>
                    <div
                      className={styles.ladderFill}
                      data-blocked={String(globalBlocked)}
                      style={{ width: `${Math.min(100, (trustStatus.approvals / trustStatus.minApprovals) * 100)}%` }}
                    />
                  </div>
                  <p className={styles.ladderLine}>
                    批准 {trustStatus.approvals} / {trustStatus.minApprovals} 次 · 驳回 {trustStatus.rejections} 次
                    {!globalBlocked && `（少于 ${trustStatus.maxRejections} 次即可升到 ${trustStageFor(trustStatus.threshold).label}）`}
                  </p>
                </>
              )}
              <p className={styles.hint}>
                {trustStatus.resetAt
                  ? `统计自上次降级 ${new Date(trustStatus.resetAt).toLocaleString("zh-CN")} 起`
                  : "统计自创建起（从未降级）"}
              </p>
            </div>
          )}
          {trustDraft !== agent.trustLevel && (
            <div className={styles.trustActions}>
              <Button type="button" variant="secondary" size="sm" onClick={saveTrustLevel}
                disabled={updatingTrust || resettingTrustKey !== null}>
                {updatingTrust ? "保存中…" : "保存信任等级"}
              </Button>
            </div>
          )}
          {(globalFrozen || globalBlocked) && (
            <div className={`${styles.trustRecovery} ${styles.globalTrustRecovery}`}>
              <span>{globalFrozen
                ? trustStatus?.freezeReason ?? "信任操作已熔断冻结。"
                : `已达 ${trustStatus?.maxRejections} 次驳回，自动升级已暂停。`}</span>
              <Button type="button" variant="secondary" size="sm" disabled={resettingTrustKey !== null || updatingTrust}
                data-testid="reset-global-trust-btn" onClick={() => void handleResetTrust()}>
                {resettingTrustKey === "__global__" ? "重置中…" : globalFrozen ? "解除熔断" : "重置信任"}
              </Button>
            </div>
          )}
          {(agent.trustLevel > 0 || (!globalFrozen && !globalBlocked)) && (
            <details>
              <summary className={styles.disclosureSummary}>高级信任操作</summary>
              <div className={`${styles.disclosureBody} ${styles.trustActions}`}>
                {agent.trustLevel > 0 && (
                  <Button type="button" size="sm" variant="ghost" onClick={demoteToZero}
                    disabled={updatingTrust || resettingTrustKey !== null}>
                    一键降级到 T0
                  </Button>
                )}
                {!globalFrozen && !globalBlocked && (
                  <Button type="button" size="sm" variant="ghost" disabled={resettingTrustKey !== null || updatingTrust}
                    data-testid="reset-global-trust-btn" onClick={() => void handleResetTrust()}>
                    {resettingTrustKey === "__global__" ? "重置中…" : "重置信任"}
                  </Button>
                )}
              </div>
            </details>
          )}

          {spaceTrustRows.length > 0 && (
            <div className={styles.spaceTrustBlock} data-testid="space-trust-section">
              {(frozenSpaces.length > 0 || customSpaces.length > 0) && (
                <>
                  <h4 className={styles.subSectionTitle}>空间信任状态</h4>
                  <ul className={styles.spaceTrustList}>
                    {frozenSpaces.map(renderSpaceTrustRow)}
                    {customSpaces.map(renderSpaceTrustRow)}
                  </ul>
                </>
              )}
              {ordinarySpaces.length > 0 && (
                <details>
                  <summary className={styles.disclosureSummary}>
                    按空间自定义信任等级（{ordinarySpaces.length} 个空间）
                  </summary>
                  <ul className={`${styles.spaceTrustList} ${styles.disclosureBody}`}>
                    {ordinarySpaces.map(renderSpaceTrustRow)}
                  </ul>
                </details>
              )}
            </div>
          )}
        </section>

        <section className={styles.section}>
          <div className={styles.sectionHeadRow}>
            <h3 className={styles.sectionTitle}>授权范围</h3>
            {onOpenPermissions && (
              <button
                type="button"
                className={styles.manageGrantBtn}
                onClick={() => onOpenPermissions(agent.id)}
              >
                在权限矩阵中管理
              </button>
            )}
          </div>
          {grants.length === 0 ? (
            <p className={styles.hint}>未授予任何显式权限</p>
          ) : (
            <ul className={styles.grantList}>
              {grants.map((g) => {
                const [objType, objId] = g.object.split(":");
                const objLabel =
                  objType === "workspace"
                    ? WORKSPACE_LABEL
                    : objType === "space"
                      ? "空间"
                      : objType === "node"
                        ? "文档"
                        : g.object;
                return (
                  <li key={g.id} className={styles.grantItem}>
                    <span className={styles.grantRelation}>{RELATION_LABEL[g.relation] ?? g.relation}</span>
                    <span className={styles.grantObject}>
                      {objLabel}
                      {g.objectTitle ? ` · ${g.objectTitle}` : <> <code className={styles.grantId}>{objId?.slice(-6)}</code></>}
                    </span>
                    {g.expiresAt && (
                      <span className={styles.grantExpiry}>过期 {new Date(g.expiresAt).toLocaleDateString("zh-CN")}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
    </>
  );

  const credentialsPanel = (
    <>
        <section className={styles.section}>
          <div className={styles.sectionHeadRow}>
            <h3 className={styles.sectionTitle}>凭据</h3>
            <Button type="button" variant="secondary" size="sm" aria-expanded={showCredentialForm}
              aria-controls={showCredentialForm ? "agent-credential-form" : undefined}
              disabled={creatingCred} onClick={() => setShowCredentialForm(!showCredentialForm)}>
              {showCredentialForm ? "收起表单" : "+ 生成新凭据"}
            </Button>
          </div>
          {newToken && (
            <div className={styles.tokenBox}>
              <p className={styles.tokenWarn}>⚠ 此 token 仅显示一次，请立即复制保存：</p>
              <code className={styles.tokenValue}>{newToken}</code>
              <div className={styles.trustActions}>
                <button
                  type="button"
                  className={styles.mcpActionBtn}
                  ref={copyTokenButton}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(newToken);
                      setCopiedNewToken(true);
                      window.setTimeout(() => setCopiedNewToken(false), 1800);
                    } catch {
                      /* ignore */
                    }
                  }}
                >
                  {copiedNewToken ? "已复制令牌" : "复制令牌"}
                </button>
                <button
                  type="button"
                  className={styles.cancelBtn}
                  onClick={() => {
                    setNewToken(null);
                    setCopiedNewToken(false);
                  }}
                >
                  已保存，关闭
                </button>
              </div>
            </div>
          )}
          <ul className={styles.credList}>
            {credentials.map((cr) => (
              <li key={cr.id} className={styles.credItem}>
                <div className={styles.credMeta}>
                  <div className={styles.credTitleRow}>
                    <span className={styles.credLabel}>{cr.label || "（无标签）"}</span>
                    <span className={styles.credKindBadge} data-kind={cr.kind ?? "pat"}>
                      {cr.kind === "oauth" ? "OAuth 2.1 短时效" : "个人令牌"}
                    </span>
                  </div>
                  <span className={styles.credDetail}>
                    {cr.lastUsedAt ? `最近使用 ${formatRelativeTimeZh(cr.lastUsedAt)}` : "从未使用"}
                    {cr.expiresAt && ` · 过期 ${new Date(cr.expiresAt).toLocaleString("zh-CN")}`}
                    {cr.oauthResource && ` · 受保护资源 ${cr.oauthResource}`}
                  </span>
                </div>
                {cr.active && (
                  <button
                    className={styles.revokeBtn}
                    onClick={() => revokeCredential(cr.id)}
                  >
                    吊销
                  </button>
                )}
                {!cr.active && <span className={styles.revokedTag}>{cr.revokedAt ? "已吊销" : "已过期"}</span>}
              </li>
            ))}
            {credentialsError ? <li className={styles.credEmpty} role="alert">{credentialsError}</li>
              : credentials.length === 0 && <li className={styles.credEmpty}>暂无凭据</li>}
          </ul>

          {showCredentialForm && (
            <form id="agent-credential-form" className={styles.credForm} onSubmit={createCredential}>
              <Input label="标签（可选）" autoFocus value={credLabel}
                onChange={(e) => setCredLabel(e.target.value)} />
              <Input label="有效天数" type="number" min={1} value={credExpiry} placeholder="留空表示永久"
                onChange={(e) => setCredExpiry(e.target.value)} />
              <Button type="submit" variant="secondary" size="sm" disabled={creatingCred}>
                {creatingCred ? "生成中…" : "生成凭据"}
              </Button>
            </form>
          )}
        </section>

        <AgentConnection disclosureRef={connectionInstructions} />
    </>
  );

  const activityPanel = (
    <>
        <section className={styles.section}>
          <h3 className={styles.sectionTitle}>最近会话</h3>
          {sessions.length === 0 && <p className={styles.hint}>暂无会话记录</p>}
          <ul className={styles.sessionList}>
            {sessions.map((s) => (
              <li key={s.id} className={styles.sessionItem}>
                <div className={styles.sessionMeta}>
                  <span className={styles.sessionTitle}>{s.title}</span>
                  <span className={styles.sessionDetail}>
                    {formatRelativeTimeZh(s.startedAt)} · <SessionStatusBadge status={s.status} />
                  </span>
                  {s.status === "failed" && s.errorMessage && (
                    <span className={styles.sessionError}>{s.errorMessage}</span>
                  )}
                </div>
                {(s.status === "open" || s.status === "closed" || s.status === "failed") && (
                  <button
                    className={styles.undoBtn}
                    onClick={() => undoSession(s.id)}
                    disabled={undoingSession === s.id}
                  >
                    {undoingSession === s.id ? "撤销中…" : "整体撤销"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>

        <section className={styles.section}>
          <h3 className={styles.sectionTitle}>最近变更</h3>
          {changes.length === 0 ? (
            <p className={styles.hint}>暂无变更记录</p>
          ) : (
            <ul className={styles.changeList}>
              {changes.map((c) => (
                <li key={c.id} className={styles.changeItem}>
                  <span className={styles.changeOp}>{OP_LABEL[c.op] ?? c.op}</span>
                  <span className={styles.changeMeta}>
                    {c.nodeId && <AppLink to={{ kind: "shortPage", nodeId: c.nodeId }}>打开关联文档 ↗</AppLink>}
                    {formatRelativeTimeZh(c.createdAt)}
                    {formatRiskLevel(c.riskClass) && <span className={styles.riskBadge} data-risk={c.riskClass}>{formatRiskLevel(c.riskClass)?.label}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
    </>
  );

  return (
    <div className={styles.detail}>
      {error && <p className={styles.errorText}>{error}</p>}

      <Tabs aria-label="Agent 详情" value={tab} onChange={onTabChange} options={[
        { value: "overview", label: "概览与配额", content: overviewPanel },
        { value: "trust", label: "信任与权限", content: trustPanel },
        { value: "credentials", label: "凭据与连接", content: credentialsPanel },
        { value: "activity", label: "会话与变更", content: activityPanel },
      ]} />

      <ConfirmDialog
        open={confirmState !== null}
        title={confirmState?.title ?? ""}
        message={confirmState?.message ?? ""}
        confirmLabel={confirmState?.confirmLabel}
        danger={confirmState?.danger}
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          const action = confirmState?.onConfirm;
          setConfirmState(null);
          if (action) void action();
        }}
      />
    </div>
  );
}

const RELATION_LABEL: Record<string, string> = {
  viewer: "只读",
  commenter: "评论",
  editor: "编辑",
  publisher: "发布",
  owner: "所有者",
  approver: "审批者",
};

const OP_LABEL: Record<string, string> = {
  "node.create": "创建文档",
  "node.setBlocks": "修改正文",
  "node.patchBlocks": "块级修改",
  "node.updateTitle": "改标题",
  "node.setReviewState": "设置审阅状态",
  "node.move": "移动文档",
  "node.delete": "删除文档",
  "node.restore": "恢复文档",
  "record.create": "新建记录",
  "record.update": "改记录",
  "collection.updateSchema": "改字段定义",
  "file.delete": "删除文件",
  "space.create": "创建空间",
  "proposal.create": "提交提案",
  "agent.dispatchTask": "派发任务",
  "agent.updateTask": "更新任务状态",
  "agent.trust.reset": "重置信任窗口",
  "agent.trust.auto_demote": "触发自动降级",
  "agent.trust.demote": "手动降级信任",
  "workspace.setAgentsFrozen": "切换全局 Agent 急停",
  "oauth.authorize": "OAuth 安装授权",
  "session.undo": "撤销会话",
};

function TrustBadge({ level }: { level: number }) {
  return (
    <span className={styles.trustBadge} data-level={level >= 3 ? "high" : level >= 1 ? "mid" : "low"}>
      {trustStageFor(level).code}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={styles.statusBadge} data-status={status}>
      {formatPrincipalAccountStatus(status)}
    </span>
  );
}

function PresenceBadge({ entry }: { entry?: PresenceEntry }) {
  return (
    <span className={entry ? styles.agentPresence : styles.statusBadge} title={entry?.summary}>
      {formatPresenceStatus(Boolean(entry), entry?.activity === "editing")}
    </span>
  );
}

function SessionStatusBadge({ status }: { status: SessionView["status"] }) {
  const label = { open: "进行中", closed: "已关闭", reverted: "已撤销", failed: "已失败" }[status];
  return <span className={styles.sessionStatus} data-status={status}>{label}</span>;
}

function initial(name: string): string {
  const ch = Array.from(name.trim())[0] ?? "?";
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

/* ── Create ───────────────────────────────────────────────────── */

interface ScopeFieldsProps {
  token: string;
  allowTags: string[] | null;
  denyTags: string[];
  externalRef: string;
  disabled: boolean;
  onAllowTagsChange: (tags: string[] | null) => void;
  onDenyTagsChange: (tags: string[]) => void;
  onExternalRefChange: (ref: string) => void;
}

function normalizeExternalRef(ref: string) {
  return ref.trim() || null;
}

function AgentScopeFields({ token, allowTags, denyTags, externalRef, disabled,
  onAllowTagsChange, onDenyTagsChange, onExternalRefChange }: ScopeFieldsProps) {
  return (
    <>
      <fieldset className={styles.tagPolicy} disabled={disabled}>
        <legend className={styles.label}>允许标签白名单</legend>
        <RadioGroup aria-label="允许标签白名单" disabled={disabled}
          value={allowTags === null ? "all" : "limited"}
          onChange={(value) => onAllowTagsChange(value === "all" ? null : [])}
          options={[
            { value: "all", label: "不限标签（默认）" },
            { value: "limited", label: "仅允许访问包含以下任一标签的内容" },
          ]} />
        {allowTags !== null && (
          <TagInput token={token} label="允许标签" value={allowTags} disabled={disabled} onChange={onAllowTagsChange} />
        )}
      </fieldset>
      <div className={styles.field}>
        <span className={styles.label}>屏蔽标签黑名单</span>
        <TagInput token={token} label="屏蔽标签" placeholder="添加屏蔽标签…" value={denyTags} disabled={disabled}
          onChange={onDenyTagsChange} />
        <span className={styles.hint}>带有任一屏蔽标签的笔记或记忆（即使同时带有允许标签）对该 Agent 一律不可见</span>
      </div>
      <Input label="外部身份标识（可选）" placeholder="ext:agent:researcher" value={externalRef} maxLength={512}
        disabled={disabled} onChange={(event) => onExternalRefChange(event.target.value)} />
    </>
  );
}

function AgentScopeSettings({ agent, token, onUpdated }: { agent: AgentView; token: string; onUpdated: (agent: AgentView) => void }) {
  const [allowDraft, setAllowDraft] = useState<string[] | null>();
  const [denyDraft, setDenyDraft] = useState<string[]>();
  const [refDraft, setRefDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const disclosure = useRef<HTMLDetailsElement>(null);
  const allowTags = allowDraft === undefined ? agent.allowTags ?? null : allowDraft;
  const denyTags = denyDraft ?? agent.denyTags ?? [];
  const externalRef = refDraft ?? agent.externalRef ?? "";
  const normalizedRef = normalizeExternalRef(externalRef);
  const allowChanged = JSON.stringify(allowTags) !== JSON.stringify(agent.allowTags ?? null);
  const denyChanged = JSON.stringify(denyTags) !== JSON.stringify(agent.denyTags ?? []);
  const scopeChanged = allowChanged || denyChanged;
  const refChanged = normalizedRef !== (agent.externalRef ?? null);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || (!scopeChanged && !refChanged)) return;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const data = await callOp<{ agent: AgentView }>("agent.update", {
        agentId: agent.id,
        ...(allowChanged ? { allowTags } : {}),
        ...(denyChanged ? { denyTags } : {}),
        ...(refChanged ? { externalRef: normalizedRef } : {}),
      }, token);
      onUpdated(data.agent);
      setAllowDraft(undefined);
      setDenyDraft(undefined);
      setRefDraft(undefined);
      setMessage("已保存操作范围。");
      if (disclosure.current?.open) {
        disclosure.current.open = false;
        disclosure.current.querySelector("summary")?.focus();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.section}>
      <details ref={disclosure}>
        <summary className={styles.disclosureSummary}>
          <span className={styles.disclosureText}>
            <strong>操作范围</strong>
            <span className={styles.disclosureMeta}>
              {agent.allowTags == null ? "跟随已有授权" : agent.allowTags.length ? `允许 ${agent.allowTags.length} 个标签` : "未允许任何标签"}
              {!!agent.denyTags?.length && ` · 排除 ${agent.denyTags.length} 个标签`}
              {agent.externalRef && " · 已绑定外部标识"}
            </span>
          </span>
          <span className={styles.disclosureEdit} aria-hidden="true">编辑</span>
        </summary>
        <form className={`${styles.form} ${styles.disclosureBody}`} onSubmit={(event) => void save(event)}>
          <AgentScopeFields token={token} allowTags={allowTags} denyTags={denyTags} externalRef={externalRef} disabled={busy}
            onAllowTagsChange={(tags) => { setMessage(""); setAllowDraft(tags); }}
            onDenyTagsChange={(tags) => { setMessage(""); setDenyDraft(tags); }}
            onExternalRefChange={(ref) => { setMessage(""); setRefDraft(ref); }} />
          {error && <p className={styles.errorText} role="alert">{error}</p>}
          <DialogFooter>
            <Button type="submit" variant="secondary" size="sm" disabled={busy || (!scopeChanged && !refChanged)}>
              {busy ? "保存中…" : "保存设置"}
            </Button>
          </DialogFooter>
        </form>
      </details>
      {message && <p className={styles.hint} role="status">{message}</p>}
    </section>
  );
}

function CreateAgentForm({
  token, onCreated, onCancel,
}: {
  token: string;
  onCreated: (a: AgentView) => void;
  onCancel: () => void;
}) {
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [agentKind, setAgentKind] = useState("");
  const [allowTags, setAllowTags] = useState<string[] | null>(null);
  const [denyTags, setDenyTags] = useState<string[]>([]);
  const [externalRef, setExternalRef] = useState("");
  const [initialRelation, setInitialRelation] = useState<"viewer" | "commenter" | "editor">("viewer");
  const [trustLevel, setTrustLevel] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const data = await callOp<{ agent: AgentView }>("agent.create", {
        handle,
        displayName,
        agentKind: agentKind || undefined,
        allowTags,
        denyTags,
        externalRef: normalizeExternalRef(externalRef),
        initialRelation,
        trustLevel,
      }, token);
      onCreated(data.agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      {error && <p className={styles.errorText}>{error}</p>}

      <div className={styles.field}>
        <label className={styles.label} htmlFor="ag-handle">标识（唯一）</label>
        <input
          id="ag-handle"
          className={styles.input}
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
          placeholder="my-agent"
          pattern="[a-z0-9_-]+"
          required
          autoFocus
        />
        <span className={styles.hint}>只允许小写字母、数字、_ 和 -</span>
      </div>

      <div className={styles.field}>
        <label className={styles.label} htmlFor="ag-name">显示名称</label>
        <input
          id="ag-name"
          className={styles.input}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder="代码整理助手"
          required
        />
      </div>

      <div className={styles.field}>
        <label className={styles.label} htmlFor="ag-kind">Agent 类型（可选）</label>
        <input
          id="ag-kind"
          className={styles.input}
          value={agentKind}
          onChange={(e) => setAgentKind(e.target.value)}
          placeholder="claude-code / codex / custom"
        />
      </div>

      <div className={styles.field}>
        <Select label="初始权限" value={initialRelation}
          onChange={(value) => setInitialRelation(value as "viewer" | "commenter" | "editor")}
          options={[
            { value: "viewer", label: "只读（浏览与检索）" },
            { value: "commenter", label: "可评论（浏览和评论）" },
            { value: "editor", label: "可编辑（按信任等级走提案）" },
          ]} />
        <span className={styles.hint}>遵循最小权限原则默认只读；创建后可随时按空间或文档精细调整授权。</span>
      </div>

      <TrustStagePicker value={trustLevel} label="初始信任等级" disabled={submitting} onChange={setTrustLevel} />

      <AgentScopeFields token={token} allowTags={allowTags} denyTags={denyTags} externalRef={externalRef} disabled={submitting}
        onAllowTagsChange={setAllowTags} onDenyTagsChange={setDenyTags} onExternalRefChange={setExternalRef} />

      <DialogFooter>
        <button type="button" className={styles.cancelBtn} onClick={onCancel}>取消</button>
        <button type="submit" className={styles.submitBtn} disabled={submitting}>
          {submitting ? "创建中…" : "创建 Agent"}
        </button>
      </DialogFooter>
    </form>
  );
}
