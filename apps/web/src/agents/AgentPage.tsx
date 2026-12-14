import { Button, Input } from "@syno/ui";
import { formatShortcut } from "../lib/shortcuts.ts";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { SettingsPanelShell } from "../settings/SettingsPanelShell.tsx";
import { lazy, Suspense, useState, useEffect, useCallback, useId, useRef } from "react";
import { authHeaders, callOp } from "../lib/api.ts";
import { XIcon } from "../components/icons.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import type { AgentDispatchDetail } from "../layout/shell/types.ts";
import type { PresenceEntry } from "../editor/EditorPane.tsx";
import { formatAgentDisplayName, TASK_STATUS_LABEL, type AgentTaskStatus, type AgentTaskView } from "./agent-tasks.ts";
import { TagInput } from "../components/TagInput.tsx";
import styles from "./AgentPage.module.css";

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

const TRUST_STAGES = [
  { value: 0, title: "L0 只读观察", description: "读取和检索已有知识，写操作受限或需审批。" },
  { value: 1, title: "L1 草稿与评论", description: "在授权范围内直接写草稿或评论，L2 和 L3 操作需人工审批。" },
  { value: 2, title: "L2 审阅协作", description: "通过日常协作积累信任，L2 和 L3 修改生成提案待审。" },
  { value: 3, title: "L3 协同免审", description: "授权范围内可直接执行 L2 可逆操作，L3 高风险操作仍需人工审批。" },
] as const;

const MANUAL_TRUST_STAGE = {
  value: 4,
  title: "L4 手动高信任",
  description: TRUST_STAGES[3].description,
};

function trustStageFor(level: number) {
  if (level >= MANUAL_TRUST_STAGE.value) return MANUAL_TRUST_STAGE;
  return TRUST_STAGES.findLast((stage) => stage.value <= level) ?? TRUST_STAGES[0];
}

function TrustStagePicker({ value, label, disabled, onChange }: {
  value: number;
  label: string;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const name = useId();
  const current = trustStageFor(value);
  return (
    <fieldset className={styles.trustStages} disabled={disabled}>
      <legend className={styles.label}>{label}</legend>
      <div className={styles.trustGrid}>
        {TRUST_STAGES.map((stage) => (
          <label className={styles.trustStage} key={stage.value}>
            <input
              type="radio"
              name={name}
              checked={Math.min(current.value, TRUST_STAGES[3].value) === stage.value}
              onChange={() => onChange(stage.value)}
              aria-label={stage.title}
              aria-description={stage.description}
            />
            <strong>{stage.title}</strong>
            <span>{stage.description}</span>
          </label>
        ))}
      </div>
      {current === MANUAL_TRUST_STAGE && (
        <p className={styles.hint}>当前为 {current.title}档，适用上方协同免审规则。</p>
      )}
    </fieldset>
  );
}

function dispatchAgentTask(agentId?: string) {
  window.dispatchEvent(new CustomEvent<AgentDispatchDetail>("syno:open-agent-dispatch", { detail: { agentId } }));
}

interface Props {
  token: string;
  onClose: () => void;
  onOpenPermissions?: (agentId: string) => void;
  embedded?: boolean;
  page?: boolean;
  presence?: PresenceEntry[];
  agentRefreshKey?: number;
  onDispatchAgent?: (agentId?: string) => void;
}

type View = "list" | "create" | "detail";
type ListTab = "agents" | "tasks";

export default function AgentPage({
  token, onClose, onOpenPermissions, embedded = false, page = false, presence, agentRefreshKey = 0, onDispatchAgent = dispatchAgentTask,
}: Props) {
  const [view, setView] = useState<View>("list");
  const [listTab, setListTab] = useState<ListTab>("agents");
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [selected, setSelected] = useState<AgentView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [quickStartOpen, setQuickStartOpen] = useState(false);

  const [freezeState, setFreezeState] = useState<AgentsFrozenState | null>(null);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [freezeConfirmOpen, setFreezeConfirmOpen] = useState(false);
  const [freezeError, setFreezeError] = useState<string | null>(null);

  const [tasks, setTasks] = useState<AgentTaskView[]>([]);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [taskStatusFilter, setTaskStatusFilter] = useState<AgentTaskStatus | "all">("all");
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);
  const agentsRequest = useRef(0);
  const tasksRequest = useRef(0);
  const previousRefreshKey = useRef(agentRefreshKey);

  const loadAgents = useCallback(async () => {
    const request = ++agentsRequest.current;
    setLoading(true);
    setError(null);
    try {
      const data = await callOp<{ principals: AgentView[] }>(
        "principal.list",
        { kind: "agent" },
        token,
      );
      if (request === agentsRequest.current) setAgents(data.principals);
    } catch (e) {
      if (request === agentsRequest.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request === agentsRequest.current) setLoading(false);
    }
  }, [token]);

  const loadFreezeState = useCallback(async () => {
    try {
      const data = await callOp<AgentsFrozenState>("workspace.getAgentsFrozen", {}, token);
      setFreezeState(data);
    } catch {
      // 无权限读取时保持静默
    }
  }, [token]);

  const loadTasks = useCallback(async (statusFilter: AgentTaskStatus | "all" = taskStatusFilter) => {
    const request = ++tasksRequest.current;
    setTasksLoading(true);
    setTasksError(null);
    try {
      const data = await callOp<{ tasks: AgentTaskView[] }>(
        "agent.listTasks",
        {
          ...(statusFilter !== "all" ? { status: statusFilter } : {}),
          limit: 50,
        },
        token,
      );
      if (request === tasksRequest.current) setTasks(Array.isArray(data.tasks) ? data.tasks : []);
    } catch (e) {
      if (request === tasksRequest.current) setTasksError(e instanceof Error ? e.message : "加载任务队列失败");
    } finally {
      if (request === tasksRequest.current) setTasksLoading(false);
    }
  }, [token, taskStatusFilter]);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents, agentRefreshKey]);

  useEffect(() => {
    void loadFreezeState();
  }, [loadFreezeState]);

  useEffect(() => {
    const shouldRefresh = previousRefreshKey.current !== agentRefreshKey;
    previousRefreshKey.current = agentRefreshKey;
    if (shouldRefresh || (view === "list" && listTab === "tasks")) {
      void loadTasks(taskStatusFilter);
    }
  }, [view, listTab, taskStatusFilter, loadTasks, agentRefreshKey]);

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
    setTasksError(null);
    try {
      const res = await callOp<{ task: AgentTaskView }>(
        "agent.updateTask",
        { taskId, status: "cancelled" },
        token,
      );
      setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)));
    } catch (e) {
      setTasksError(e instanceof Error ? e.message : "取消任务失败");
    } finally {
      setUpdatingTaskId(null);
    }
  }

  function openDetail(agent: AgentView) {
    setSelected(agent);
    setView("detail");
  }

  return (
    <SettingsPanelShell embedded={embedded} onClose={onClose} drawer label={page ? "Agents" : "Agent 管理"}
      className={[styles.panel, embedded && styles.panelEmbedded, page && styles.panelPage].filter(Boolean).join(" ")}>
      <header className={styles.header}>
        <h2 className={styles.title}>
          {view === "list" && (page ? "Agents" : "Agent 管理")}
          {view === "create" && "新建 Agent"}
          {view === "detail" && (selected ? formatAgentDisplayName(selected.displayName, selected.trustLevel) : "Agent 详情")}
        </h2>
        {view === "detail" && selected && <TrustBadge level={selected.trustLevel} />}
        <div className={styles.headerActions}>
          {view === "list" && (
            <>
              {listTab === "agents" && (
                <Button type="button" size="sm" variant="primary" onClick={() => onDispatchAgent()}>派发任务</Button>
              )}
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
                onClick={() => setView("create")}
              >
                + 新建 Agent
              </button>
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
              向该 Agent 派发任务
            </Button>
          )}
          {freezeState?.agentsFrozen === false && (
            <button
              type="button"
              className={styles.createBtn}
              disabled={freezeBusy}
              data-testid="agent-freeze-toggle-btn"
              onClick={() => setFreezeConfirmOpen(true)}
            >
              {freezeBusy ? "处理中…" : "全局急停"}
            </button>
          )}
          {view !== "list" && (
            <button className={styles.backBtn} onClick={() => { setView("list"); setSelected(null); }}>
              ← 返回
            </button>
          )}
          {!embedded && (
            <button className={styles.closeBtn} onClick={onClose} aria-label="关闭"><XIcon /></button>
          )}
        </div>
      </header>

      {freezeState?.agentsFrozen && (
        <div className={styles.freezeBanner} data-testid="agent-freeze-banner" role="status">
          <div className={styles.freezeBannerText}>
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
        </div>
      )}
      {freezeError && <p className={styles.errorText} role="alert">{freezeError}</p>}

      {view === "list" && (
        <div className={styles.subTabs} role="tablist" aria-label="Agent 视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={listTab === "agents"}
            className={styles.subTab}
            data-active={listTab === "agents" ? "true" : undefined}
            data-testid="agent-tab-agents"
            onClick={() => setListTab("agents")}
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
            onClick={() => setListTab("tasks")}
          >
            任务队列{tasks.length > 0 ? `（${tasks.length}）` : ""}
          </button>
        </div>
      )}

      <div className={styles.body}>
        {view === "list" && listTab === "agents" && (
          <AgentList
            agents={agents}
            presence={presence}
            loading={loading}
            error={error}
            onRetry={loadAgents}
            onSelect={openDetail}
            onDispatchAgent={onDispatchAgent}
          />
        )}
        {view === "list" && listTab === "tasks" && (
          <AgentTaskQueue
            tasks={tasks}
            loading={tasksLoading}
            error={tasksError}
            statusFilter={taskStatusFilter}
            updatingTaskId={updatingTaskId}
            onChangeFilter={setTaskStatusFilter}
            onRefresh={() => void loadTasks(taskStatusFilter)}
            onCancelTask={(id) => void cancelTask(id)}
            onDispatchAgent={() => onDispatchAgent()}
          />
        )}
        {view === "create" && (
          <CreateAgentForm
            token={token}
            onCreated={(agent) => {
              setAgents((prev) => [agent, ...prev]);
              setSelected(agent);
              setView("detail");
            }}
            onCancel={() => setView("list")}
          />
        )}
        {view === "detail" && selected && (
          <AgentDetail
            key={selected.id}
            agent={selected}
            token={token}
            onOpenPermissions={onOpenPermissions}
            onUpdated={(updated) => {
              setSelected((current) => current?.id === updated.id ? updated : current);
              setAgents((prev) => prev.map((a) => a.id === updated.id ? updated : a));
            }}
          />
        )}
      </div>
      <ConfirmDialog
        open={freezeConfirmOpen}
        title="确认全局急停冻结所有 Agent"
        message={"开启后，当前工作区内所有 Agent 的一切写操作（含提案提交）将被立即拦截拒绝。\n人类成员的编辑与审批不受影响，可随时解除冻结。"}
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
    </SettingsPanelShell>
  );

}

/* ── List ─────────────────────────────────────────────────────── */

function AgentList({
  agents, presence, loading, error, onRetry, onSelect, onDispatchAgent,
}: {
  agents: AgentView[];
  presence?: PresenceEntry[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onSelect: (a: AgentView) => void;
  onDispatchAgent: (agentId: string) => void;
}) {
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
    <div className={styles.listWrap}>
      {loading && <p className={styles.state}>加载中…</p>}
      {!loading && error && (
        <div className={styles.state}>
          <p className={styles.errorText}>{error}</p>
          <button type="button" className={styles.mcpActionBtn} onClick={onRetry}>重试</button>
        </div>
      )}
      {!loading && !error && agents.length === 0 && (
        <div className={styles.empty}>
          <p>还没有 Agent</p>
          <p className={styles.emptyHint}>点击右上角「新建 Agent」创建第一个协作助手，或在下方展开远程 MCP 接入说明。</p>
        </div>
      )}
      {!loading && !error && agents.length > 0 && (
        <ul className={styles.agentList}>
          {agents.map((a) => {
            const online = presence?.find((entry) => entry.kind === "agent" && entry.principalId === a.id);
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
                  {online ? (
                    <span className={styles.agentPresence} title={online.summary}>
                      {online.activity === "editing" ? "写入中" : "在线"}
                    </span>
                  ) : <StatusBadge status={a.status} />}
                  <span className={styles.hint} title={trustStageFor(a.trustLevel).description}>
                    {trustStageFor(a.trustLevel).title}
                  </span>
                  {a.quota?.maxWritesPerDay != null && (
                    <span className={styles.hint}>今日写入 {a.writesLastDay ?? 0}/{a.quota.maxWritesPerDay}</span>
                  )}
                  {a.status === "active" && (
                    <Button
                      className={styles.agentDispatch}
                      type="button"
                      size="sm"
                      variant="secondary"
                      aria-label={`向 ${a.displayName} 派发任务`}
                      onClick={() => onDispatchAgent(a.id)}
                    >
                      派发任务
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <details className={styles.mcpDisclosure}>
        <summary className={styles.mcpSummary}>
          <span className={styles.mcpSummaryLabel}>远程 MCP 接入与技术详情</span>
          <span className={styles.mcpSummaryCaret} aria-hidden="true">▾</span>
        </summary>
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
    </div>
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
  error,
  statusFilter,
  updatingTaskId,
  onChangeFilter,
  onRefresh,
  onCancelTask,
  onDispatchAgent,
}: {
  tasks: AgentTaskView[];
  loading: boolean;
  error: string | null;
  statusFilter: AgentTaskStatus | "all";
  updatingTaskId: string | null;
  onChangeFilter: (next: AgentTaskStatus | "all") => void;
  onRefresh: () => void;
  onCancelTask: (taskId: string) => void;
  onDispatchAgent: () => void;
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
          <Button type="button" size="sm" variant="primary" onClick={onDispatchAgent}>+ 派发任务</Button>
        </div>
      </div>

      {error && <p className={styles.errorText}>{error}</p>}

      {loading && tasks.length === 0 ? (
        <p className={styles.state}>加载任务队列中…</p>
      ) : tasks.length === 0 ? (
        <div className={styles.empty}>
          <p>暂无符合条件的 Agent 任务</p>
          <p className={styles.emptyHint}>
            可从 {formatShortcut("Mod+K")} 打开命令面板派发任务，也可由协作 Agent 自动拆分子任务。
          </p>
          <Button type="button" size="sm" variant="primary" onClick={onDispatchAgent}>+ 派发任务</Button>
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
                        title={`由 ${t.delegatedByName} 发起 A2A 子委托（深度 L${t.delegationDepth}）`}
                      >
                        A2A 子委托 · L{t.delegationDepth}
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
                  <span>· {t.nodeId ? "文档任务" : t.spaceId ? "空间任务" : "全局任务"}</span>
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
  agent, token, onUpdated, onOpenPermissions,
}: {
  agent: AgentView;
  token: string;
  onUpdated: (a: AgentView) => void;
  onOpenPermissions?: (agentId: string) => void;
}) {
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [grants, setGrants] = useState<GrantView[]>([]);
  const [changes, setChanges] = useState<ChangeView[]>([]);
  const [creatingCred, setCreatingCred] = useState(false);
  const [credLabel, setCredLabel] = useState("");
  const [credExpiry, setCredExpiry] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copiedNewToken, setCopiedNewToken] = useState(false);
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
  const [undoingSession, setUndoingSession] = useState<string | null>(null);
  const [trustStatus, setTrustStatus] = useState<TrustStatus | null>(null);
  const [spaceTrustRows, setSpaceTrustRows] = useState<
    Array<{ space: SpaceSummary; status: TrustStatus }>
  >([]);
  const [resettingTrustKey, setResettingTrustKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadCredentials();
    loadSessions();
    loadGrants();
    loadChanges();
    loadTrustStatus();
    loadSpaceTrustStatuses();
  }, [agent.id]);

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
      const spaces = Array.isArray(spRes.spaces) ? spRes.spaces.slice(0, 20) : [];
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
    if (resettingTrustKey) return;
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
      const data = await res.json() as { credentials: Credential[] };
      setCredentials(data.credentials);
    } catch { /* skip */ }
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
    setCreatingCred(true);
    setError(null);
    setNewToken(null);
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
      if (!res.ok) throw new Error(data.error?.message ?? "创建失败");
      setNewToken(data.token ?? null);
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
    if (trustDraft === agent.trustLevel) return;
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
      title: "降级到 L0",
      message: `确认把 @${agent.handle} 降级到 L0？\n此后所有 L2+ 操作都需人工审批，信任阶梯的批准计数从零开始。`,
      confirmLabel: "降级到 L0",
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

  return (
    <div className={styles.detail}>
      {error && <p className={styles.errorText}>{error}</p>}

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>基本信息</h3>
        <dl className={styles.meta}>
          <dt>标识</dt><dd>@{agent.handle}</dd>
          <dt>类型</dt><dd>{agent.agentKind ?? "—"}</dd>
          <dt>状态</dt><dd><StatusBadge status={agent.status} /></dd>
          <dt>创建时间</dt><dd>{agent.createdAt ? new Date(agent.createdAt).toLocaleString("zh-CN") : "—"}</dd>
        </dl>
        <button
          className={agent.status === "active" ? styles.suspendBtn : styles.cancelBtn}
          onClick={toggleStatus}
        >
          {agent.status === "active" ? "暂停 Agent" : "恢复 Agent"}
        </button>
      </section>

      <AgentScopeSettings key={agent.id} agent={agent} token={token} onUpdated={onUpdated} />

      <section className={styles.section}>
        <TrustStagePicker value={trustDraft} label="信任等级" disabled={updatingTrust} onChange={setTrustDraft} />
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
                    data-blocked={String(trustStatus.rejections >= trustStatus.maxRejections)}
                    style={{ width: `${Math.min(100, (trustStatus.approvals / trustStatus.minApprovals) * 100)}%` }}
                  />
                </div>
                <p className={styles.ladderLine}>
                  批准 {trustStatus.approvals} / {trustStatus.minApprovals} 次 · 驳回 {trustStatus.rejections} 次
                  {trustStatus.rejections >= trustStatus.maxRejections
                    ? `（已达 ${trustStatus.maxRejections} 次，暂不会自动升级）`
                    : `（少于 ${trustStatus.maxRejections} 次即可升到 L${trustStatus.threshold}）`}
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
        <div className={styles.trustActions}>
          {trustDraft !== agent.trustLevel && (
            <button
              className={styles.cancelBtn}
              onClick={saveTrustLevel}
              disabled={updatingTrust}
            >
              {updatingTrust ? "保存中…" : "保存信任等级"}
            </button>
          )}
          {agent.trustLevel > 0 && (
            <button className={styles.suspendBtn} onClick={demoteToZero} disabled={updatingTrust}>
              一键降级到 L0
            </button>
          )}
          <button
            type="button"
            className={styles.cancelBtn}
            disabled={resettingTrustKey !== null}
            data-testid="reset-global-trust-btn"
            onClick={() => void handleResetTrust()}
          >
            {resettingTrustKey === "__global__" ? "重置中…" : "重置信任 / 解除熔断"}
          </button>
        </div>

        {/* 空间级信任阶梯与熔断状态 */}
        {spaceTrustRows.length > 0 && (
          <div className={styles.spaceTrustBlock} data-testid="space-trust-section">
            <h4 className={styles.subSectionTitle}>空间级信任阶梯与熔断状态</h4>
            <ul className={styles.spaceTrustList}>
              {spaceTrustRows.map(({ space, status: st }) => {
                const isFrozen = Boolean(
                  st.frozenUntil && Date.parse(st.frozenUntil) > Date.now(),
                );
                const consec = st.consecutiveRejections ?? 0;
                const busyThis =
                  resettingTrustKey === space.id || resettingTrustKey === `lvl:${space.id}`;
                return (
                  <li
                    key={space.id}
                    className={styles.spaceTrustRow}
                    data-frozen={isFrozen ? "true" : undefined}
                  >
                    <div className={styles.spaceTrustHead}>
                      <div className={styles.spaceTrustNameRow}>
                        <span className={styles.spaceTrustName}>{space.name}</span>
                        <TrustBadge level={st.trustLevel} />
                        {st.autoExecuteL2 && (
                          <span className={styles.autoExecTag}>L2 免审</span>
                        )}
                        {isFrozen && (
                          <span
                            className={styles.circuitBreakerBadge}
                            data-testid="space-circuit-breaker-badge"
                            title={st.freezeReason ?? "连续驳回触发自动熔断"}
                          >
                            熔断冻结中
                          </span>
                        )}
                      </div>
                      <div className={styles.spaceTrustControls}>
                        <select
                          aria-label={`${space.name} 信任等级`}
                          className={styles.spaceTrustSelect}
                          value={st.trustLevel}
                          disabled={busyThis}
                          onChange={(e) =>
                            void handleSpaceTrustLevelChange(space.id, Number(e.target.value))
                          }
                        >
                          {st.trustLevel >= MANUAL_TRUST_STAGE.value && (
                            <option value={st.trustLevel} disabled>{MANUAL_TRUST_STAGE.title}</option>
                          )}
                          {TRUST_STAGES.map((stage) => (
                            <option key={stage.value} value={stage.value}>
                              {stage.title}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className={isFrozen ? styles.unfreezeBtnSm : styles.cancelBtnSm}
                          disabled={busyThis}
                          data-testid={`reset-space-trust-${space.id}`}
                          onClick={() => void handleResetTrust(space.id)}
                        >
                          {resettingTrustKey === space.id ? "处理中…" : "重置信任 / 解除熔断"}
                        </button>
                      </div>
                    </div>
                    <p className={styles.spaceTrustStats}>
                      批准 {st.approvals} / {st.minApprovals} 次 · 驳回 {st.rejections} 次
                      {consec > 0 && (
                        <span className={styles.consecRejectWarn}>
                          {" "}· 连续驳回 {consec} 次
                        </span>
                      )}
                    </p>
                    {isFrozen && (
                      <p className={styles.freezeReasonLine}>
                        {st.freezeReason || "连续驳回触发空间熔断器"}
                        {st.frozenUntil
                          ? `（冻结至 ${new Date(st.frozenUntil).toLocaleTimeString("zh-CN")}）`
                          : ""}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>

      <section className={styles.section} aria-label="操作配额">
        <h3 className={styles.sectionTitle}>操作配额（防失控限流）</h3>
        <div className={styles.quotaStatsRow}>
          <div className={styles.quotaStatBox}>
            <span className={styles.quotaStatLabel}>近 1 小时写操作</span>
            <span className={styles.quotaStatValue}>
              {agent.writesLastHour ?? 0} /{" "}
              {agent.quota?.maxWritesPerHour ? `${agent.quota.maxWritesPerHour} 次` : "不限"}
            </span>
          </div>
          <div className={styles.quotaStatBox}>
            <span className={styles.quotaStatLabel}>近 24 小时写操作</span>
            <span className={styles.quotaStatValue}>
              {agent.writesLastDay ?? 0} /{" "}
              {agent.quota?.maxWritesPerDay ? `${agent.quota.maxWritesPerDay} 次` : "不限"}
            </span>
          </div>
        </div>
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
          <label className={styles.fieldLabel}>
            每小时写操作上限
            <input
              type="number"
              min={1}
              className={styles.input}
              placeholder="留空表示不限制"
              value={quotaHourDraft}
              onChange={(e) => setQuotaHourDraft(e.target.value)}
            />
          </label>
          <label className={styles.fieldLabel}>
            每日写操作上限
            <input
              type="number"
              min={1}
              className={styles.input}
              placeholder="留空表示不限制"
              value={quotaDayDraft}
              onChange={(e) => setQuotaDayDraft(e.target.value)}
            />
          </label>
        </div>
        <button
          type="button"
          className={styles.cancelBtn}
          disabled={savingQuota}
          onClick={async () => {
            setSavingQuota(true);
            setError(null);
            try {
              const maxWritesPerHour = quotaHourDraft.trim() ? Number(quotaHourDraft.trim()) : null;
              const maxWritesPerDay = quotaDayDraft.trim() ? Number(quotaDayDraft.trim()) : null;
              const data = await callOp<{ agent: AgentView }>(
                "agent.update",
                {
                  agentId: agent.id,
                  quota: { maxWritesPerHour, maxWritesPerDay },
                },
                token,
              );
              onUpdated({
                ...data.agent,
                writesLastHour: agent.writesLastHour,
                writesLastDay: agent.writesLastDay,
              });
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            } finally {
              setSavingQuota(false);
            }
          }}
        >
          {savingQuota ? "保存配额中…" : "保存操作配额"}
        </button>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>凭据</h3>
        {newToken && (
          <div className={styles.tokenBox}>
            <p className={styles.tokenWarn}>⚠ 此 token 仅显示一次，请立即复制保存：</p>
            <code className={styles.tokenValue}>{newToken}</code>
            <div className={styles.trustActions}>
              <button
                type="button"
                className={styles.mcpActionBtn}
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
            <li key={cr.id} className={styles.credItem} data-active={String(cr.active)}>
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
          {credentials.length === 0 && <li className={styles.credEmpty}>暂无凭据</li>}
        </ul>

        <form className={styles.credForm} onSubmit={createCredential}>
          <input
            className={styles.inputSm}
            value={credLabel}
            onChange={(e) => setCredLabel(e.target.value)}
            placeholder="标签（可选）"
          />
          <input
            className={styles.inputSm}
            type="number"
            min={1}
            value={credExpiry}
            onChange={(e) => setCredExpiry(e.target.value)}
            placeholder="有效天数（空=永久）"
          />
          <button type="submit" className={styles.cancelBtn} disabled={creatingCred}>
            {creatingCred ? "生成中…" : "生成新凭据"}
          </button>
        </form>
      </section>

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
                  ? "工作空间"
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
                  {formatRelativeTimeZh(c.createdAt)}
                  {c.riskClass >= 2 && <span className={styles.riskBadge} data-risk={c.riskClass}>L{c.riskClass}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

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
      L{level}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={styles.statusBadge} data-status={status}>
      {status === "active" ? "活跃" : status === "suspended" ? "已暂停" : status}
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
        <label className={styles.tagChoice}>
          <input type="radio" name="agent-allow-tags" checked={allowTags === null} onChange={() => onAllowTagsChange(null)} />
          不限标签（默认）
        </label>
        <label className={styles.tagChoice}>
          <input type="radio" name="agent-allow-tags" checked={allowTags !== null} onChange={() => onAllowTagsChange([])} />
          仅允许访问包含以下任一标签的内容
        </label>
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
      setMessage("已保存。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>可见内容与外部绑定</h3>
      <form className={styles.form} onSubmit={(event) => void save(event)}>
        <AgentScopeFields token={token} allowTags={allowTags} denyTags={denyTags} externalRef={externalRef} disabled={busy}
          onAllowTagsChange={(tags) => { setMessage(""); setAllowDraft(tags); }}
          onDenyTagsChange={(tags) => { setMessage(""); setDenyDraft(tags); }}
          onExternalRefChange={(ref) => { setMessage(""); setRefDraft(ref); }} />
        {error && <p className={styles.errorText} role="alert">{error}</p>}
        {message && <p className={styles.hint} role="status">{message}</p>}
        <div className={styles.formActions}>
          <Button type="submit" variant="secondary" size="sm" disabled={busy || (!scopeChanged && !refChanged)}>
            {busy ? "保存中…" : "保存设置"}
          </Button>
        </div>
      </form>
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
        <label className={styles.label} htmlFor="ag-relation">初始权限</label>
        <select
          id="ag-relation"
          className={styles.input}
          value={initialRelation}
          onChange={(e) => setInitialRelation(e.target.value as "viewer" | "commenter" | "editor")}
        >
          <option value="viewer">只读（推荐：仅浏览与检索，最小权限）</option>
          <option value="commenter">可评论（浏览 + 发表评论）</option>
          <option value="editor">可编辑（可读写并按信任等级走提案）</option>
        </select>
        <span className={styles.hint}>遵循最小权限原则默认只读；创建后可随时按空间或文档精细调整授权。</span>
      </div>

      <TrustStagePicker value={trustLevel} label="初始信任等级" disabled={submitting} onChange={setTrustLevel} />

      <AgentScopeFields token={token} allowTags={allowTags} denyTags={denyTags} externalRef={externalRef} disabled={submitting}
        onAllowTagsChange={setAllowTags} onDenyTagsChange={setDenyTags} onExternalRefChange={setExternalRef} />

      <div className={styles.formActions}>
        <button type="button" className={styles.cancelBtn} onClick={onCancel}>取消</button>
        <button type="submit" className={styles.submitBtn} disabled={submitting}>
          {submitting ? "创建中…" : "创建 Agent"}
        </button>
      </div>
    </form>
  );
}
