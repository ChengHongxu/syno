/**
 * `⌘K` 向 Agent 派发任务弹窗：
 * 让人类直接在当前页面或工作空间作用域下选择已启用的 Agent、填写指令并触发 `agent.dispatchTask`，
 * 实时写入审计链、Outbox（唤醒匹配 Webhook）与 Agent 收件箱任务提及。
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button, Modal } from "@syno/ui";
import { callOp } from "../lib/api.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import { AgentIcon } from "../components/icons.tsx";
import styles from "./AgentTaskDispatchModal.module.css";

interface AgentItem {
  id: string;
  handle: string;
  displayName: string;
  agentKind: string | null;
  status: string;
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

const DISPATCH_STATUS_LABEL: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  input_required: "待输入",
  completed: "已完成",
  failed: "已失败",
  cancelled: "已取消",
};

const PRESET_INSTRUCTIONS = [
  "梳理本周待办并补全负责人",
  "按结论先行的结构润色当前文档",
  "检查缺少来源依据的段落并补充引用",
] as const;

export interface AgentTaskDispatchModalProps {
  open: boolean;
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
  spaceId: string | null;
  spaceName: string;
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
  const [instruction, setInstruction] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<DispatchTaskResponse | null>(null);
  const canSubmit = !loading && !loadError && selectedAgentId !== "" && instruction.trim() !== "" && !submitting;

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
      const res = await callOp<DispatchTaskResponse>(
        "agent.dispatchTask",
        {
          agentId: selectedAgentId,
          instruction: instruction.trim(),
          ...(nodeId ? { nodeId } : {}),
          ...(spaceId ? { spaceId } : {}),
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
      title="向 Agent 派发任务"
      size="md"
      footer={
        <div className={styles.footerRow}>
          <span className={styles.footerHint}>
            {nodeId
              ? "将写入 Agent 任务队列、审计链、文档待办提及与 Outbox（Webhook）"
              : "将写入 Agent 任务队列、审计链与 Outbox（Webhook），Agent 可直接拉取执行"}
          </span>
          <div className={styles.footerBtns}>
            <Button variant="ghost" size="sm" type="button" onClick={onClose}>
              关闭
            </Button>
            {agents.length > 0 && (
              <Button
                variant="primary"
                size="sm"
                type="button"
                disabled={!canSubmit}
                data-testid="agent-dispatch-submit"
                onClick={() => void handleSubmit()}
              >
                {submitting ? "派发中…" : `立即派发 (${formatShortcut("Mod+Enter")})`}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <form className={styles.root} data-testid="agent-dispatch-modal" onSubmit={handleSubmit}>
        <div className={styles.scopeBanner}>
          <span className={styles.scopeIcon} aria-hidden>
            <AgentIcon size={16} />
          </span>
          <div className={styles.scopeText}>
            <span className={styles.scopeLabel}>作用范围</span>
            <strong className={styles.scopeValue}>
              {nodeId ? `页面「${nodeTitle?.trim() || "无标题"}」` : `工作空间「${spaceName || "默认空间"}」`}
            </strong>
          </div>
        </div>

        {!loading && !loadError && initialAgentId && !selectedAgentId && (
          <p className={styles.mutedText} role="status">
            所选 Agent 当前不可用或已暂停，请重新选择活跃 Agent。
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
            <p className={styles.emptyTitle}>当前工作空间还没有已启用的 Agent</p>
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
            <div className={styles.field}>
              <span className={styles.label}>选择目标 Agent</span>
              <div className={styles.agentGrid} role="radiogroup" aria-label="目标 Agent">
                {agents.map((a) => {
                  const active = a.id === selectedAgentId;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={styles.agentChip}
                      data-active={active ? "true" : undefined}
                      data-testid={`agent-dispatch-target-${a.handle}`}
                      onClick={() => setSelectedAgentId(a.id)}
                    >
                      <span className={styles.agentName}>{a.displayName}</span>
                      <span className={styles.agentHandle}>@{a.handle}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className={styles.field}>
              <label htmlFor="agent-dispatch-instruction" className={styles.label}>
                任务指令
              </label>
              <div className={styles.presets}>
                {PRESET_INSTRUCTIONS.map((preset) => (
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
                placeholder="描述希望 Agent 完成的具体事项，例如：整理下方会议纪要为待办事项，并附上原句依据…"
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
                {DISPATCH_STATUS_LABEL[result.status] ?? result.status}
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
                {result.matchedWebhooks > 0
                  ? `已写入任务队列并命中 ${result.matchedWebhooks} 个 Webhook，外部 Runtime 将自动唤醒。`
                  : result.nodeId
                    ? "已持久化到 Agent 任务队列并写入文档待办提及，等待 Agent 拉取执行。"
                    : "已持久化到 Agent 任务队列（无需绑定文档），等待 Agent 拉取执行。"}
              </span>
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}
