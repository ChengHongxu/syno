import type { ServerResponse } from "node:http";
import type { Pool } from "pg";
import { withReadClient, type PrincipalRow } from "@syno/db";
import { assertDelegatedAccess } from "@syno/operations";
import { AppError, ulid } from "@syno/shared";

const MAX_SESSIONS = 256;
const SESSION_IDLE_MS = 30 * 60_000;
const RING_BUFFER_LIMIT = 50;
const KEEPALIVE_INTERVAL_MS = 25_000;

export type ParsedMcpResourceUri =
  | { kind: "workspace_tree"; workspaceId: string }
  | { kind: "workspace_presence"; workspaceId: string }
  | { kind: "node"; nodeId: string; format: "md" | "json" }
  | { kind: "schema"; collectionId: string };

export function parseMcpResourceUri(uri: string): ParsedMcpResourceUri | null {
  const treeMatch = /^syno:\/\/workspace\/([^/]+)\/tree$/.exec(uri);
  if (treeMatch) return { kind: "workspace_tree", workspaceId: treeMatch[1]! };

  const presenceMatch = /^syno:\/\/workspace\/([^/]+)\/presence$/.exec(uri);
  if (presenceMatch) return { kind: "workspace_presence", workspaceId: presenceMatch[1]! };

  const mdMatch = /^syno:\/\/node\/([^/]+)\/md$/.exec(uri);
  if (mdMatch) return { kind: "node", nodeId: mdMatch[1]!, format: "md" };

  const jsonMatch = /^syno:\/\/node\/([^/]+)\/json$/.exec(uri);
  if (jsonMatch) return { kind: "node", nodeId: jsonMatch[1]!, format: "json" };

  const schemaMatch = /^syno:\/\/schema\/([^/]+)$/.exec(uri);
  if (schemaMatch) return { kind: "schema", collectionId: schemaMatch[1]! };

  return null;
}

interface McpSessionState {
  id: string;
  principalId: string;
  workspaceId: string;
  subscriptions: Map<string, string | null>;
  streams: Set<ServerResponse>;
  backlog: Array<{ eventId: string; frame: string }>;
  lastActiveAt: number;
  nextSeq: number;
}

interface InflightCall {
  controller: AbortController;
  principalId: string;
  sessionId: string | null;
  taskId: string | null;
  agentSessionId: string | null;
}

/**
 * MCP Session、SSE 事件流、资源订阅推送（`notifications/resources/updated`）
 * 与运行中请求取消控制器（`notifications/cancelled`）。
 */
export class McpSessionHub {
  private readonly sessions = new Map<string, McpSessionState>();
  private readonly inflight = new Map<string, InflightCall>();
  private keepaliveTimer: NodeJS.Timeout | null = null;

  private ensureKeepaliveTimer(): void {
    if (this.keepaliveTimer) return;
    this.keepaliveTimer = setInterval(() => {
      const now = Date.now();
      for (const session of this.sessions.values()) {
        for (const res of session.streams) {
          if (res.writableEnded || res.destroyed) {
            session.streams.delete(res);
            continue;
          }
          try {
            res.write(": ping\n\n");
          } catch {
            session.streams.delete(res);
          }
        }
        if (session.streams.size === 0 && now - session.lastActiveAt > SESSION_IDLE_MS) {
          this.sessions.delete(session.id);
        }
      }
      if (this.sessions.size === 0 && this.keepaliveTimer) {
        clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = null;
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.keepaliveTimer.unref();
  }

  private pruneOldestIfFull(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (s.streams.size === 0 && now - s.lastActiveAt > SESSION_IDLE_MS) {
        this.sessions.delete(id);
      }
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      let oldestId: string | null = null;
      let oldestAt = Infinity;
      for (const [id, s] of this.sessions) {
        if (s.streams.size === 0 && s.lastActiveAt < oldestAt) {
          oldestAt = s.lastActiveAt;
          oldestId = id;
        }
      }
      if (!oldestId) {
        const first = this.sessions.keys().next().value;
        if (first) this.sessions.delete(first);
        else break;
      } else {
        this.sessions.delete(oldestId);
      }
    }
  }

  createOrGetSession(principal: PrincipalRow, requestedSessionId?: string | null): McpSessionState {
    if (requestedSessionId) {
      const existing = this.sessions.get(requestedSessionId);
      if (existing) {
        if (existing.principalId !== principal.id) {
          throw new AppError("forbidden", "禁止访问其他主体的 MCP 会话");
        }
        existing.lastActiveAt = Date.now();
        return existing;
      }
    }

    this.pruneOldestIfFull();
    const id = ulid();
    const session: McpSessionState = {
      id,
      principalId: principal.id,
      workspaceId: principal.workspace_id,
      subscriptions: new Map(),
      streams: new Set(),
      backlog: [],
      lastActiveAt: Date.now(),
      nextSeq: 0,
    };
    this.sessions.set(id, session);
    this.ensureKeepaliveTimer();
    return session;
  }

  getSessionForOwner(sessionId: string, principalId: string): McpSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new AppError("not_found", "MCP 会话不存在或已过期");
    }
    if (session.principalId !== principalId) {
      throw new AppError("forbidden", "禁止操作其他主体的 MCP 会话");
    }
    session.lastActiveAt = Date.now();
    return session;
  }

  deleteSession(sessionId: string, principalId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.principalId !== principalId) {
      throw new AppError("forbidden", "禁止删除其他主体的 MCP 会话");
    }
    for (const res of session.streams) {
      if (!res.writableEnded) res.end();
    }
    session.streams.clear();
    this.sessions.delete(sessionId);
    return true;
  }

  subscribe(sessionId: string, principalId: string, uri: string, actByPrincipalId?: string | null): void {
    const session = this.getSessionForOwner(sessionId, principalId);
    session.subscriptions.set(uri, actByPrincipalId ?? null);
  }

  unsubscribe(sessionId: string, principalId: string, uri: string): void {
    const session = this.getSessionForOwner(sessionId, principalId);
    session.subscriptions.delete(uri);
  }

  attachStream(sessionId: string, principalId: string, res: ServerResponse, lastEventId?: string | null): void {
    const session = this.getSessionForOwner(sessionId, principalId);
    this.ensureKeepaliveTimer();

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "mcp-session-id": session.id,
    });
    res.write(`: connected session=${session.id}\n\n`);
    res.flushHeaders?.();

    if (lastEventId) {
      const idx = session.backlog.findIndex((item) => item.eventId === lastEventId);
      if (idx >= 0) {
        for (const item of session.backlog.slice(idx + 1)) {
          res.write(item.frame);
        }
      }
    }

    session.streams.add(res);
    const detach = () => {
      session.streams.delete(res);
      session.lastActiveAt = Date.now();
    };
    res.once("close", detach);
    res.once("error", detach);
  }

  private pushSessionEvent(session: McpSessionState, payload: unknown): void {
    const eventId = String(++session.nextSeq);
    const frame = `id: ${eventId}\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`;
    session.backlog.push({ eventId, frame });
    if (session.backlog.length > RING_BUFFER_LIMIT) {
      session.backlog.shift();
    }
    for (const res of session.streams) {
      if (res.writableEnded || res.destroyed) {
        session.streams.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        session.streams.delete(res);
      }
    }
  }

  sendProgress(
    sessionId: string | null | undefined,
    progressToken: string | number,
    progress: number,
    total?: number,
    message?: string,
  ): void {
    if (!sessionId) return;
    const session = this.sessions.get(sessionId);
    if (!session || session.streams.size === 0) return;
    this.pushSessionEvent(session, {
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress,
        ...(total !== undefined ? { total } : {}),
        ...(message !== undefined ? { message } : {}),
      },
    });
  }

  registerInflight(
    principalId: string,
    requestId: string | number | null | undefined,
    sessionId?: string | null,
    opts?: { taskId?: string | null; agentSessionId?: string | null },
  ): AbortController {
    const controller = new AbortController();
    if (requestId === null || requestId === undefined) return controller;
    const key = `${principalId}:${String(requestId)}`;
    this.inflight.set(key, {
      controller,
      principalId,
      sessionId: sessionId ?? null,
      taskId: opts?.taskId ?? null,
      agentSessionId: opts?.agentSessionId ?? null,
    });
    return controller;
  }

  unregisterInflight(principalId: string, requestId: string | number | null | undefined): void {
    if (requestId === null || requestId === undefined) return;
    this.inflight.delete(`${principalId}:${String(requestId)}`);
  }

  cancelInflight(
    principalId: string,
    requestId: string | number | null | undefined,
    reason?: string,
  ): boolean {
    if (requestId === null || requestId === undefined) return false;
    const key = `${principalId}:${String(requestId)}`;
    const entry = this.inflight.get(key);
    if (!entry) return false;
    this.inflight.delete(key);
    entry.controller.abort(new AppError("cancelled", reason || "请求已取消"));
    return true;
  }

  /** 按 taskId、agentSessionId 或 MCP SessionId 批量中止关联的在途请求（供 MCP tasks/cancel 使用） */
  cancelInflightByTaskOrSession(opts: {
    principalId?: string | null;
    taskId?: string | null;
    agentSessionId?: string | null;
    mcpSessionId?: string | null;
    reason?: string;
  }): number {
    let aborted = 0;
    for (const [key, entry] of this.inflight.entries()) {
      const matchTask = Boolean(opts.taskId && entry.taskId === opts.taskId);
      const matchAgentSession = Boolean(
        opts.agentSessionId && entry.agentSessionId === opts.agentSessionId,
      );
      const matchMcpSession = Boolean(
        opts.mcpSessionId &&
          entry.sessionId === opts.mcpSessionId &&
          (!opts.principalId || entry.principalId === opts.principalId),
      );
      if (matchTask || matchAgentSession || matchMcpSession) {
        this.inflight.delete(key);
        entry.controller.abort(new AppError("cancelled", opts.reason || "关联任务已取消"));
        aborted += 1;
      }
    }
    return aborted;
  }

  async notifyNodeUpdated(
    pool: Pool,
    workspaceId: string,
    nodeId: string,
    opts?: { treeChanged?: boolean; schemaChanged?: boolean },
  ): Promise<number> {
    const nodeMd = `syno://node/${nodeId}/md`;
    const nodeJson = `syno://node/${nodeId}/json`;
    const schemaUri = `syno://schema/${nodeId}`;
    const treeUri = `syno://workspace/${workspaceId}/tree`;

    const candidates: Array<{ session: McpSessionState; uri: string }> = [];
    for (const session of this.sessions.values()) {
      if (session.workspaceId !== workspaceId || session.subscriptions.size === 0) continue;
      if (session.subscriptions.has(nodeMd)) candidates.push({ session, uri: nodeMd });
      if (session.subscriptions.has(nodeJson)) candidates.push({ session, uri: nodeJson });
      if (opts?.schemaChanged && session.subscriptions.has(schemaUri)) {
        candidates.push({ session, uri: schemaUri });
      }
      if (opts?.treeChanged && session.subscriptions.has(treeUri)) {
        candidates.push({ session, uri: treeUri });
      }
    }

    if (candidates.length === 0) return 0;

    return withReadClient(pool, workspaceId, async (client) => {
      let sent = 0;
      const principalIds = [...new Set(candidates.flatMap(({ session, uri }) => {
        const actBy = session.subscriptions.get(uri);
        return actBy ? [session.principalId, actBy] : [session.principalId];
      }))];
      const principalRes = await client.query<PrincipalRow>(
        "select * from principals where id = any($1::text[]) and workspace_id = $2",
        [principalIds, workspaceId],
      );
      const principalById = new Map<string, PrincipalRow>();
      for (const row of principalRes.rows) {
        principalById.set(row.id, row);
      }

      const accessCache = new Map<string, boolean>();
      for (const { session, uri } of candidates) {
        const principal = principalById.get(session.principalId);
        const actById = session.subscriptions.get(uri);
        if (actById === undefined) continue;
        const actBy = actById ? principalById.get(actById) : null;
        if (!principal || principal.status !== "active" || (actById && actBy?.status !== "active")) {
          session.subscriptions.delete(uri);
          continue;
        }
        const parsed = parseMcpResourceUri(uri);
        if (!parsed) {
          session.subscriptions.delete(uri);
          continue;
        }
        const tree = parsed.kind === "workspace_tree";
        const actorKey = `${principal.id}:${actById ?? ""}`;
        const cacheKey = `${actorKey}:${tree ? `ws:${parsed.workspaceId}` : `node:${nodeId}`}`;
        let allowed = accessCache.get(cacheKey);
        if (allowed === undefined) {
          try {
            const target =
              parsed.kind === "workspace_tree"
                ? ({ type: "workspace", id: workspaceId, anyScope: true } as const)
                : ({ type: "node", id: nodeId } as const);
            await assertDelegatedAccess(client, principal, actBy, "viewer", target);
            allowed = true;
          } catch {
            allowed = false;
          }
          accessCache.set(cacheKey, allowed);
        }

        if (session.subscriptions.get(uri) !== actById) continue;
        if (!allowed) {
          session.subscriptions.delete(uri);
          continue;
        }
        if (tree && actBy) {
          const eventKey = `${actorKey}:tree-node:${nodeId}`;
          let canViewNode = accessCache.get(eventKey);
          if (canViewNode === undefined) {
            try {
              await assertDelegatedAccess(client, principal, actBy, "viewer", { type: "node", id: nodeId, includeDeleted: true });
              canViewNode = true;
            } catch (err) {
              if (!(err instanceof AppError)) throw err;
              canViewNode = false;
            }
            accessCache.set(eventKey, canViewNode);
          }
          if (!canViewNode || session.subscriptions.get(uri) !== actById) continue;
        }

        this.pushSessionEvent(session, {
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: { uri },
        });
        sent += 1;
      }
      return sent;
    });
  }

  closeAll(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const entry of this.inflight.values()) {
      entry.controller.abort(new AppError("cancelled", "服务端正在关闭"));
    }
    this.inflight.clear();
    for (const session of this.sessions.values()) {
      for (const res of session.streams) {
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      }
      session.streams.clear();
    }
    this.sessions.clear();
  }
}
