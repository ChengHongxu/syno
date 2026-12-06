import type { PrincipalRow } from "@syno/db";

export interface AgentPresenceStep {
  op: string;
  summary: string;
  at: string;
}

export interface AgentPresenceItem {
  principalId: string;
  kind: "agent";
  handle: string;
  displayName: string;
  nodeId: string | null;
  activity: "viewing" | "editing";
  op: string;
  summary: string;
  sessionId: string | null;
  steps: AgentPresenceStep[];
  updatedAt: string;
  expiresAt: number;
}

const WRITE_OPS = new Set([
  "node.create",
  "node.setBlocks",
  "node.patchBlocks",
  "node.updateTitle",
  "node.move",
  "node.delete",
  "node.restore",
  "record.create",
  "record.update",
  "collection.updateSchema",
  "proposal.create",
]);

const VIEW_TTL_MS = 25_000;
const EDIT_TTL_MS = 15_000;
const EDIT_STICKY_MS = 6_000;
const MAX_STEPS = 5;

function clip(text: string, maxLen: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

/** 将内部操作名与参数概括为人类一眼看懂的中文动作描述（用于可解释等待流） */
export function describeAgentActivity(opName: string, rawInput: unknown): string {
  const obj = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
  switch (opName) {
    case "search":
    case "block.search": {
      const q = typeof obj.query === "string" ? clip(obj.query, 20) : "";
      return q ? `正在检索「${q}」` : "正在检索工作空间";
    }
    case "space.list":
    case "node.list":
      return "正在浏览目录结构";
    case "node.get":
    case "node.backlinks":
    case "node.edges":
      return "正在读取文档内容";
    case "node.patchBlocks": {
      const count = Array.isArray(obj.patches) ? obj.patches.length : 0;
      return count > 0 ? `正在修改 ${count} 个块` : "正在局部修改正文";
    }
    case "node.setBlocks": {
      const count = Array.isArray(obj.blocks) ? obj.blocks.length : 0;
      return count > 0 ? `正在更新正文（${count} 个块）` : "正在更新正文";
    }
    case "node.create": {
      const title = typeof obj.title === "string" ? clip(obj.title, 20) : "";
      return title ? `正在新建「${title}」` : "正在新建文档";
    }
    case "node.updateTitle":
      return "正在重命名文档";
    case "node.updateProps":
      return "正在更新文档属性";
    case "proposal.create":
      return "正在提交变更提案";
    case "collection.query":
    case "record.create":
    case "record.update":
      return "正在处理数据库记录";
    case "session.create":
      return "正在开启工作会话";
    case "session.close":
      return "正在收尾工作会话";
    default:
      return `正在执行 ${opName}`;
  }
}

export class AgentActivityTracker {
  private readonly byWorkspace = new Map<string, Map<string, AgentPresenceItem>>();

  constructor(
    private readonly onNodeBroadcast?: (nodeId: string, item: AgentPresenceItem) => void,
    private readonly onNodeClear?: (nodeId: string, principalId: string) => void,
  ) {}

  record(
    principal: PrincipalRow,
    opName: string,
    rawInput: unknown,
    optsOrNow?: number | { sessionId?: string | null; now?: number },
  ): AgentPresenceItem | null {
    if (principal.kind !== "agent") return null;

    const now = typeof optsOrNow === "number" ? optsOrNow : (optsOrNow?.now ?? Date.now());
    const explicitSessionId = typeof optsOrNow === "object" ? optsOrNow?.sessionId : undefined;

    const obj = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
    const nodeId =
      typeof obj.nodeId === "string"
        ? obj.nodeId
        : typeof obj.collectionId === "string"
          ? obj.collectionId
          : null;

    const isWrite = WRITE_OPS.has(opName);
    let wsMap = this.byWorkspace.get(principal.workspace_id);
    if (!wsMap) {
      wsMap = new Map();
      this.byWorkspace.set(principal.workspace_id, wsMap);
    }

    const rawPrev = wsMap.get(principal.id);
    const prev = rawPrev && rawPrev.expiresAt > now ? rawPrev : undefined;
    const keepEditing =
      !isWrite &&
      prev?.activity === "editing" &&
      now - new Date(prev.updatedAt).getTime() < EDIT_STICKY_MS;

    const activity: "viewing" | "editing" = isWrite || keepEditing ? "editing" : "viewing";
    const ttl = activity === "editing" ? EDIT_TTL_MS : VIEW_TTL_MS;
    const nowIso = new Date(now).toISOString();
    const summary = describeAgentActivity(opName, rawInput);
    const nextSteps = [
      ...(prev?.steps ?? []),
      { op: opName, summary, at: nowIso },
    ].slice(-MAX_STEPS);

    const item: AgentPresenceItem = {
      principalId: principal.id,
      kind: "agent",
      handle: principal.handle,
      displayName: principal.display_name,
      nodeId: nodeId ?? prev?.nodeId ?? null,
      activity,
      op: opName,
      summary,
      sessionId: explicitSessionId !== undefined ? explicitSessionId : (prev?.sessionId ?? null),
      steps: nextSteps,
      updatedAt: nowIso,
      expiresAt: now + ttl,
    };
    wsMap.set(principal.id, item);

    if (item.nodeId && this.onNodeBroadcast) {
      this.onNodeBroadcast(item.nodeId, item);
    }
    return item;
  }

  /** 将长任务进度通知同步写入当前 Agent 在线步骤流，便于人类在编辑器实时观察进展 */
  recordProgress(
    principal: PrincipalRow,
    opName: string,
    message: string,
    opts?: { nodeId?: string | null; sessionId?: string | null; progress?: number; total?: number },
  ): AgentPresenceItem | null {
    if (principal.kind !== "agent") return null;
    const now = Date.now();
    let wsMap = this.byWorkspace.get(principal.workspace_id);
    if (!wsMap) {
      wsMap = new Map();
      this.byWorkspace.set(principal.workspace_id, wsMap);
    }
    const rawPrev = wsMap.get(principal.id);
    const prev = rawPrev && rawPrev.expiresAt > now ? rawPrev : undefined;
    const pct =
      opts?.progress !== undefined && opts.total !== undefined && opts.total > 0
        ? ` (${Math.min(100, Math.round((opts.progress / opts.total) * 100))}%)`
        : "";
    const summary = clip(`${message || describeAgentActivity(opName, {})}${pct}`, 60);
    const nowIso = new Date(now).toISOString();
    const activity = prev?.activity ?? (WRITE_OPS.has(opName) ? "editing" : "viewing");
    const ttl = activity === "editing" ? EDIT_TTL_MS : VIEW_TTL_MS;
    const nextSteps = [...(prev?.steps ?? []), { op: opName, summary, at: nowIso }].slice(-MAX_STEPS);

    const item: AgentPresenceItem = {
      principalId: principal.id,
      kind: "agent",
      handle: principal.handle,
      displayName: principal.display_name,
      nodeId: opts?.nodeId ?? prev?.nodeId ?? null,
      activity,
      op: opName,
      summary,
      sessionId: opts?.sessionId ?? prev?.sessionId ?? null,
      steps: nextSteps,
      updatedAt: nowIso,
      expiresAt: now + ttl,
    };
    wsMap.set(principal.id, item);

    if (item.nodeId && this.onNodeBroadcast) {
      this.onNodeBroadcast(item.nodeId, item);
    }
    return item;
  }

  /** 人类中断会话或停用 Agent 时立即清除在线态，并向所在文档协作房间广播退出 */
  clear(workspaceId: string, principalId: string): void {
    const wsMap = this.byWorkspace.get(workspaceId);
    if (!wsMap) return;
    const prev = wsMap.get(principalId);
    if (!prev) return;
    wsMap.delete(principalId);
    if (prev.nodeId && this.onNodeClear) {
      this.onNodeClear(prev.nodeId, principalId);
    }
  }

  listActive(workspaceId: string, nodeId?: string | null, now = Date.now()): AgentPresenceItem[] {
    const wsMap = this.byWorkspace.get(workspaceId);
    if (!wsMap) return [];
    const out: AgentPresenceItem[] = [];
    for (const [id, entry] of wsMap.entries()) {
      if (entry.expiresAt <= now) {
        wsMap.delete(id);
        continue;
      }
      if (nodeId && entry.nodeId && entry.nodeId !== nodeId) continue;
      out.push(entry);
    }
    return out;
  }
}
