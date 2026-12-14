import { z } from "zod";
import { defineOp } from "../types.js";
import { normalizeAgentQuota, type AgentQuota } from "./agents.js";

export interface PrincipalView {
  id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  displayName: string;
  email?: string | null;
  ownerId: string | null;
  agentKind: string | null;
  allowTags?: string[] | null;
  denyTags?: string[];
  externalRef?: string | null;
  trustLevel: number;
  quota?: AgentQuota;
  writesLastHour?: number;
  writesLastDay?: number;
  status: string;
  lastActiveAt: string | null;
  createdAt: string;
}

/**
 * 主体目录。人类用它确认「这个 Agent 是谁、归谁管、能碰什么」；
 * Agent 用它发现同事。返回结果不含凭据信息。
 */
export const principalList = defineOp({
  name: "principal.list",
  title: "列出成员与 Agent",
  description:
    "列出工作空间内的人类成员与 Agent，包括每个 Agent 的 owner、类型与信任等级。" +
    "回答「这里有哪些 Agent 在和我一起工作」时使用。只读操作。",
  input: z.object({
    kind: z.enum(["human", "agent", "service"]).optional(),
  }),
  output: z.object({ principals: z.array(z.custom<PrincipalView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<{
      id: string;
      kind: PrincipalView["kind"];
      handle: string;
      display_name: string;
      email: string | null;
      owner_id: string | null;
      agent_kind: string | null;
      allow_tags: string[] | null;
      deny_tags: string[];
      external_ref: string | null;
      trust_level: number;
      quota: Record<string, unknown>;
      writes_last_hour: number;
      writes_last_day: number;
      status: string;
      last_active_at: Date | null;
      created_at: Date;
    }>(
      `select p.id, p.kind, p.handle, p.display_name, p.email, p.owner_id, p.agent_kind, p.allow_tags, p.deny_tags, p.external_ref,
              p.trust_level, p.quota, p.status, p.created_at,
              (select max(c.created_at) from changes c where c.principal_id = p.id) as last_active_at,
              (select count(*)::int from changes c where c.principal_id = p.id and c.created_at >= now() - interval '1 hour') as writes_last_hour,
              (select count(*)::int from changes c where c.principal_id = p.id and c.created_at >= now() - interval '24 hours') as writes_last_day
         from principals p
        where p.workspace_id = $1
          and ($2::text is null or p.kind = $2)
        order by p.kind, p.created_at`,
      [ctx.principal.workspace_id, input.kind ?? null],
    );
    return {
      principals: res.rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        handle: r.handle,
        displayName: r.display_name,
        email: r.email,
        ownerId: r.owner_id,
        agentKind: r.agent_kind,
        ...(r.kind !== "human" ? { allowTags: r.allow_tags, denyTags: r.deny_tags, externalRef: r.external_ref } : {}),
        trustLevel: r.trust_level,
        quota: normalizeAgentQuota(r.quota),
        writesLastHour: r.writes_last_hour,
        writesLastDay: r.writes_last_day,
        status: r.status,
        lastActiveAt: r.last_active_at ? r.last_active_at.toISOString() : null,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const principalWhoami = defineOp({
  name: "principal.whoami",
  title: "我是谁",
  description:
    "返回当前身份、所属工作空间与信任等级。Agent 在开始工作前调用它可以确认自己的权限边界。只读操作。",
  input: z.object({}),
  output: z.object({ principal: z.custom<PrincipalView>() }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx) {
    const p = ctx.principal;
    return {
      principal: {
        id: p.id,
        kind: p.kind,
        handle: p.handle,
        displayName: p.display_name,
        ownerId: p.owner_id,
        agentKind: p.agent_kind,
        trustLevel: p.trust_level,
        status: p.status,
        lastActiveAt: null,
        createdAt: (p as unknown as { created_at?: Date }).created_at?.toISOString() ?? new Date(0).toISOString(),
      },
    };
  },
});
