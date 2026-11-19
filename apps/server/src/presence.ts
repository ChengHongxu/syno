import type { PrincipalRow } from "@syno/db";

export interface AgentPresenceItem {
  principalId: string;
  kind: "agent";
  handle: string;
  displayName: string;
  nodeId: string | null;
  activity: "viewing" | "editing";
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

export class AgentActivityTracker {
  private readonly byWorkspace = new Map<string, Map<string, AgentPresenceItem>>();

  constructor(
    private readonly onNodeBroadcast?: (nodeId: string, item: AgentPresenceItem) => void,
  ) {}

  record(
    principal: PrincipalRow,
    opName: string,
    rawInput: unknown,
    now = Date.now(),
  ): AgentPresenceItem | null {
    if (principal.kind !== "agent") return null;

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

    const prev = wsMap.get(principal.id);
    const keepEditing =
      !isWrite &&
      prev?.activity === "editing" &&
      now - new Date(prev.updatedAt).getTime() < EDIT_STICKY_MS;

    const activity: "viewing" | "editing" = isWrite || keepEditing ? "editing" : "viewing";
    const ttl = activity === "editing" ? EDIT_TTL_MS : VIEW_TTL_MS;

    const item: AgentPresenceItem = {
      principalId: principal.id,
      kind: "agent",
      handle: principal.handle,
      displayName: principal.display_name,
      nodeId: nodeId ?? prev?.nodeId ?? null,
      activity,
      updatedAt: new Date(now).toISOString(),
      expiresAt: now + ttl,
    };
    wsMap.set(principal.id, item);

    if (item.nodeId && this.onNodeBroadcast) {
      this.onNodeBroadcast(item.nodeId, item);
    }
    return item;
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
