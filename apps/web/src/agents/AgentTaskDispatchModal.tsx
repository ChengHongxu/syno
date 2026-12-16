import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button, DialogFooter, Modal, Select } from "@syno/ui";
import { callOp } from "../lib/api.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import { DISPATCH_TASK_LABEL, formatAgentTrustLevel, formatPresenceStatus, SPACE_LABEL, UNTITLED_PAGE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { useOpQuery } from "../state/queryStore.ts";
import type { PresenceEntry } from "../editor/EditorPane.tsx";
import { dispatchPresets, formatAgentDisplayName, TASK_STATUS_LABEL, type AgentTaskStatus } from "./agent-tasks.ts";
import { AgentIcon } from "../components/icons.tsx";
import styles from "./AgentTaskDispatchModal.module.css";

const WORKSPACE_SCOPE = "workspace";

interface AgentItem {
  id: string;
  handle: string;
  displayName: string;
  agentKind: string | null;
  status: string;
  trustLevel: number;
}

interface DispatchTaskResponse {
  taskId: string;
  changeId: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  nodeId: string | null;
  spaceId: string | null;
  delegationDepth: number;
  status: string;
  matchedWebhooks: number;
}

export interface AgentTaskDispatchModalProps {
  open: boolean;
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
  spaceId: string | null;
  spaceName: string;
  presence: readonly PresenceEntry[];
  initialAgentId?: string;
  initialInstruction?: string;
  onClose: () => void;
  onConnectAgent: () => void;
  onDispatched?: (res: DispatchTaskResponse) => void;
}

export default function AgentTaskDispatchModal({
  open,
  token,
  nodeId,
  nodeTitle,
  spaceId,
  spaceName,
  presence,
  initialAgentId,
  initialInstruction,
  onClose,
  onConnectAgent,
  onDispatched,
}: AgentTaskDispatchModalProps) {
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const [agents, setAgents] = useState<AgentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [targetSpaceId, setTargetSpaceId] = useState(spaceId);
  const [instruction, setInstruction] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<DispatchTaskResponse | null>(null);
  const canSubmit = !loading && !loadError && selectedAgentId !== "" && instruction.trim() !== "" && !submitting;
  const { data: spaceList } = useOpQuery<{ spaces: Array<{ id: string; name: string }> }>("space.list", {}, token);
  const spaces = spaceList?.spaces ?? [];
  const matchedSpace = nodeId ? undefined : spaces.find((space) => space.id === targetSpaceId);
  const targetSpaceName = matchedSpace?.name
    || (targetSpaceId === spaceId ? spaceName : "") || "未命名空间";
  const spaceOptions = !nodeId && spaces.length > 1 ? [
    { value: WORKSPACE_SCOPE, label: `全${WORKSPACE_LABEL}` },
    ...spaces.map(({ id, name }) => ({ value: id, label: name })),
  ] : null;
  if (spaceOptions && targetSpaceId && !matchedSpace) {
    spaceOptions.push({ value: targetSpaceId, label: targetSpaceName });
  }

  const onlineAgentIds = new Set(presence.filter((entry) => entry.kind === "agent").map((entry) => entry.principalId));
  const agentOptions = agents.map((agent) => ({
    value: agent.id,
    label: [
      `${formatAgentDisplayName(agent.displayName, agent.trustLevel)} (@${agent.handle})`,
      agent.agentKind,
      formatAgentTrustLevel(Math.min(agent.trustLevel, 3))?.label,
      formatPresenceStatus(onlineAgentIds.has(agent.id)),
    ].filter(Boolean).join(" · "),
  }));

  useEffect(() => {
    if (open) setTargetSpaceId(spaceId);
  }, [open, spaceId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSubmitError(null);
    setResult(null);
    setAgents([]);
    setSelectedAgentId("");
    setInstruction(initialInstruction?.slice(0, 2000) ?? "");
    callOp<{ principals: AgentItem[] }>("principal.list", { kind: "agent" }, token)
      .then((res) => {
        if (cancelled) return;
        const active = (Array.isArray(res.principals) ? res.principals : []).filter(
          (a) => a.status === "active",
        );
        setAgents(active);
        setSelectedAgentId(initialAgentId
          ? active.find((agent) => agent.id === initialAgentId)?.id ?? ""
          : active[0]?.id ?? "");
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : "加载 Agent 列表失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, token, initialAgentId, initialInstruction]);

  useLayoutEffect(() => {
    if (!open || loading || !initialInstruction || !instructionRef.current) return;
    const focusInstruction = () => instructionRef.current?.focus({ preventScroll: true });
    focusInstruction();
    // The shared modal assigns initial focus on its first animation frame.
    const frame = requestAnimationFrame(focusInstruction);
    return () => cancelAnimationFrame(frame);
  }, [open, loading, initialInstruction]);

  async function handleSubmit(e?: FormEvent) {
    e?.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const dispatchSpaceId = nodeId ? spaceId : targetSpaceId;
      const res = await callOp<DispatchTaskResponse>(
        "agent.dispatchTask",
        {
          agentId: selectedAgentId,
          instruction: instruction.trim(),
          ...(nodeId ? { nodeId } : {}),
          ...(dispatchSpaceId ? { spaceId: dispatchSpaceId } : {}),
        },
        token,
      );
      setResult(res);
      setInstruction("");
      onDispatched?.(res);
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : "派发任务失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={DISPATCH_TASK_LABEL}
      size="md"
      footer={
        <DialogFooter hint={agents.length > 0 ? `按 ${formatShortcut("Mod+Enter")} 派发` : undefined}>
          <Button variant="ghost" size="sm" type="button" onClick={onClose}>关闭</Button>
          {agents.length > 0 && (
            <Button variant="primary" size="sm" type="submit" form="agent-dispatch-form"
              disabled={!canSubmit} data-testid="agent-dispatch-submit">
              {submitting ? "派发中…" : DISPATCH_TASK_LABEL}
            </Button>
          )}
        </DialogFooter>
      }
    >
      <form id="agent-dispatch-form" className={styles.root} data-testid="agent-dispatch-modal" onSubmit={handleSubmit}>
        <div className={styles.scopeBanner}>
          <span className={styles.scopeIcon} aria-hidden>
            <AgentIcon size={16} />
          </span>
          {spaceOptions ? (
            <Select label="作用范围" size="sm" wrapperClassName={styles.scopeSelect} options={spaceOptions}
              value={targetSpaceId ?? WORKSPACE_SCOPE} disabled={submitting}
              onChange={(value) => setTargetSpaceId(value === WORKSPACE_SCOPE ? null : String(value))} />
          ) : (
            <div className={styles.scopeText}>
              <span className={styles.scopeLabel}>作用范围</span>
              <strong className={styles.scopeValue}>
                {nodeId ? `页面「${nodeTitle?.trim() || UNTITLED_PAGE_LABEL}」`
                  : targetSpaceId ? `${SPACE_LABEL}「${targetSpaceName}」` : WORKSPACE_LABEL}
              </strong>
            </div>
          )}
        </div>

        {!loading && !loadError && initialAgentId && !selectedAgentId && (
          <p className={styles.mutedText} role="status">
            所选 Agent 当前不可用或已暂停，请重新选择已启用的 Agent。
          </p>
        )}

        {loading ? (
          <p className={styles.mutedText}>正在读取可用 Agent…</p>
        ) : loadError ? (
          <div className={styles.errorBox} role="alert">
            {loadError}
          </div>
        ) : agents.length === 0 ? (
          <div className={styles.emptyBox} data-testid="agent-dispatch-empty">
            <p className={styles.emptyTitle}>当前工作区还没有已启用的 Agent</p>
            <p className={styles.mutedText}>
              先通过「3 分钟接入 Agent」创建一个 Claude Code / Cursor / Codex 主体并启用，即可直接向它派发任务。
            </p>
            <Button
              variant="primary"
              size="sm"
              type="button"
              onClick={() => {
                onClose();
                onConnectAgent();
              }}
            >
              前往接入 Agent
            </Button>
          </div>
        ) : (
          <>
            <Select label="目标 Agent" searchPlaceholder="搜索 Agent…" value={selectedAgentId}
              options={agentOptions} disabled={submitting}
              onChange={(value) => setSelectedAgentId(String(value))} />
            {selectedAgentId && !onlineAgentIds.has(selectedAgentId) && (
              <p className={styles.mutedText} role="status">所选 Agent 当前离线，派发后任务将排队等待其上线处理。</p>
            )}

            <div className={styles.field}>
              <label htmlFor="agent-dispatch-instruction" className={styles.label}>
                任务指令
              </label>
              <div className={styles.presets}>
                {dispatchPresets(nodeId).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={styles.presetChip}
                    onClick={() => setInstruction(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <textarea
                ref={instructionRef}
                id="agent-dispatch-instruction"
                name="agentDispatchInstruction"
                className={styles.textarea}
                rows={4}
                maxLength={2000}
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder="描述希望 Agent 完成的具体事项…"
                data-testid="agent-dispatch-textarea"
                autoFocus
              />
            </div>
          </>
        )}

        {submitError && (
          <div className={styles.errorBox} role="alert">
            {submitError}
          </div>
        )}

        {result && (
          <div className={styles.successBox} role="status" data-testid="agent-dispatch-success">
            <div className={styles.successHeader}>
              <span>
                已向 {result.agentName}（@{result.agentHandle}）创建任务
              </span>
              <span className={styles.successStatusBadge} data-testid="agent-dispatch-status">
                {TASK_STATUS_LABEL[result.status as AgentTaskStatus] ?? result.status}
              </span>
            </div>
            <div className={styles.successDetail}>
              <span>
                任务 ID：
                <code className={styles.taskIdCode} data-testid="agent-dispatch-task-id" title={result.taskId}>
                  {result.taskId}
                </code>
              </span>
              <span>
                {result.nodeId
                  ? "任务已进入队列，并已在页面添加一条待办。"
                  : "任务已进入队列，可在 Agents 的任务队列查看进度。"}
              </span>
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}
