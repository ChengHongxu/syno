export type AgentTaskStatus = "queued" | "running" | "input_required" | "completed" | "failed" | "cancelled";

export interface AgentTaskView {
  id: string;
  assigneeAgentId: string;
  assigneeName: string;
  assigneeHandle: string;
  delegatedByPrincipalId: string;
  delegatedByName: string;
  invokerHumanId: string | null;
  delegationDepth: number;
  parentTaskId: string | null;
  nodeId: string | null;
  spaceId: string | null;
  title: string;
  instructions: string;
  status: AgentTaskStatus;
  progressPercent: number | null;
  progressMessage: string | null;
  sessionId: string | null;
  resultSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

export const TASK_STATUS_LABEL: Record<AgentTaskStatus, string> = {
  queued: "排队中",
  running: "执行中",
  input_required: "待人工输入",
  completed: "已完成",
  failed: "已失败",
  cancelled: "已取消",
};

export function formatAgentDisplayName(displayName: string, trustLevel: number): string {
  const suffix = /(?:\s*（L(\d+)）|\s*\(L(\d+)\)|\s+L(\d+))\s*$/i.exec(displayName);
  if (!suffix || (suffix[1] ?? suffix[2] ?? suffix[3]) !== String(trustLevel)) return displayName;
  return displayName.slice(0, suffix.index).trimEnd() || displayName;
}
