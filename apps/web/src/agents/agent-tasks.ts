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
  const suffix = /(?:\s*（[LT](\d+)）|\s*\([LT](\d+)\)|\s+[LT](\d+))\s*$/i.exec(displayName);
  if (!suffix || (suffix[1] ?? suffix[2] ?? suffix[3]) !== String(trustLevel)) return displayName;
  return displayName.slice(0, suffix.index).trimEnd() || displayName;
}

export function agentDetailTab(tab?: string) {
  return tab === "trust" || tab === "credentials" || tab === "activity" ? tab : "overview";
}

export function dispatchPresets(nodeId: string | null) {
  return nodeId ? [
    "按结论先行的结构润色当前文档",
    "提炼当前文档的要点和待办",
    "检查缺少来源依据的段落并补充引用",
  ] : [
    "整理本周新增笔记",
    "梳理待办与过期文档",
    "按主题归纳近期的协作进展",
  ];
}
