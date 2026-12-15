export const WORKSPACE_LABEL = "工作区";
export const SPACE_LABEL = "空间";
export const CAPTURE_NOTEBOOK_TITLE = "速记本";
export const DISPATCH_TASK_LABEL = "派发任务";
export const UNTITLED_PAGE_LABEL = "无标题";

export const AGENT_TRUST_LEVELS = [
  { code: "T0", name: "观察者", label: "T0 观察者", summary: "只读检索与观察，写操作需人工审批" },
  { code: "T1", name: "建议者", label: "T1 建议者", summary: "在授权范围内写草稿或评论，中/高风险需审批" },
  { code: "T2", name: "协作者", label: "T2 协作者", summary: "日常协作提交修改提案，由人工审阅合并" },
  { code: "T3", name: "自主代理", label: "T3 自主代理", summary: "授权范围内中风险可逆操作免审，高风险始终需审批" },
] as const;

export const OPERATION_RISK_LEVELS = [
  { code: "R0", label: "低风险", tone: "neutral" },
  { code: "R1", label: "常规", tone: "info" },
  { code: "R2", label: "中风险", tone: "warning" },
  { code: "R3", label: "高风险", tone: "danger" },
] as const;

export function formatAgentTrustLevel(level: number | null | undefined) {
  return typeof level === "number" ? AGENT_TRUST_LEVELS[level] ?? null : null;
}

export function formatRiskLevel(level: number | null | undefined) {
  return typeof level === "number" ? OPERATION_RISK_LEVELS[level] ?? null : null;
}

export function formatRiskEscalation(from: number | null | undefined, to: number | null | undefined) {
  return `${formatRiskLevel(from)?.label ?? "未知风险"} → ${formatRiskLevel(to)?.label ?? "未知风险"}`;
}

export function formatPrincipalAccountStatus(status: string | null | undefined) {
  switch (status) {
    case "active": return "已启用";
    case "suspended": return "已暂停";
    case "revoked": return "已吊销";
    default: return "未知状态";
  }
}

export function formatPresenceStatus(online: boolean, editing = false) {
  if (!online) return "离线";
  return editing ? "写入中" : "在线";
}

const REVIEW_STATES = {
  verified: { label: "已验证", tone: "success" },
  stale: { label: "已过期", tone: "warning" },
  unverified: { label: "未验证", tone: "neutral" },
} as const;

export function formatReviewState(state: string | null | undefined) {
  return state === "verified" || state === "stale" ? REVIEW_STATES[state] : REVIEW_STATES.unverified;
}

function normalizeCount(count: number) {
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
}

export function formatWorkspaceActorCounts(humans: number, agents: number) {
  return `${normalizeCount(humans)} 位成员 · ${normalizeCount(agents)} 个 Agent`;
}
