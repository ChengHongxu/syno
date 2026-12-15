import type { PrincipalRow } from "@syno/db";
import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import { recordChange } from "../audit.js";
import { hasWorkspaceRelation, subjectOf, syncEffectiveAccessForPrincipal } from "../policy.js";
import { defineOp } from "../types.js";
import { normalizeAgentQuota, type AgentQuota } from "./agents.js";
import { assertRemainingWorkspaceHumanOwner } from "./grants.js";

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

export const principalInvite = defineOp({
  name: "principal.invite",
  title: "邀请成员",
  description: "创建人类成员账号（供 SSO 登录或配合管理员设置初始密码），并授予工作区角色。",
  input: z.object({
    displayName: z.string().trim().min(1).max(80),
    handle: z.string().min(2).max(40).regex(/^[a-z0-9_-]+$/, "handle 只允许小写字母、数字、_ 和 -"),
    email: z.email().max(320).optional(),
    role: z.enum(["viewer", "commenter", "editor", "publisher", "approver"]).default("viewer"),
  }),
  output: z.object({ principal: z.custom<PrincipalView>() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 3,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const { displayName, handle, email, role } = input;
    const workspaceId = ctx.principal.workspace_id;
    const id = ulid();
    const created = await c.query<PrincipalRow & { created_at: Date }>(
      `insert into principals (id, workspace_id, kind, handle, display_name, email)
       values ($1, $2, 'human', $3, $4, $5)
       on conflict (workspace_id, handle) do nothing returning *`,
      [id, workspaceId, handle, displayName, email ?? null],
    );
    const row = created.rows[0];
    if (!row) throw new AppError("conflict", `handle @${handle} 已被使用`);

    await c.query(
      `insert into grants (id, workspace_id, subject, relation, object, granted_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [ulid(), workspaceId, subjectOf(id), role, `workspace:${workspaceId}`, ctx.principal.id],
    );
    await syncEffectiveAccessForPrincipal(c, workspaceId, id);
    await recordChange(c, ctx, {
      op: "principal.invite", riskClass: 3, nodeId: null,
      payload: { principalId: id, displayName, handle, role },
      inverse: null,
    });
    return {
      principal: {
        id, kind: row.kind, handle, displayName, email: email ?? null,
        ownerId: null, agentKind: null, trustLevel: row.trust_level, status: row.status,
        lastActiveAt: null, createdAt: row.created_at.toISOString(),
      },
    };
  },
});

const MemberStatusSchema = z.enum(["active", "suspended"]);

export const principalSetStatus = defineOp({
  name: "principal.setStatus",
  title: "更新成员状态",
  description: "启用或暂停当前工作区的人类成员。",
  input: z.object({ principalId: z.string().min(1), status: MemberStatusSchema }),
  output: z.object({ principalId: z.string(), status: MemberStatusSchema }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 3,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute({ principalId, status }, ctx, c) {
    const workspaceId = ctx.principal.workspace_id;
    if (status === "suspended" && (principalId === ctx.principal.id || principalId === ctx.actByPrincipal?.id)) {
      throw new AppError("bad_request", "不能暂停自己的成员身份");
    }
    // An owner might have been suspended by a status change ahead of this one.
    if (!await hasWorkspaceRelation(c, ctx.principal, "owner") ||
        (ctx.actByPrincipal && !await hasWorkspaceRelation(c, ctx.actByPrincipal, "owner"))) {
      throw new AppError("forbidden", "需要工作区所有者权限");
    }
    const result = await c.query<{ status: PrincipalRow["status"] }>(
      `select status from principals where workspace_id = $1 and id = $2 and kind = 'human' for update`,
      [workspaceId, principalId],
    );
    const before = result.rows[0]?.status;
    if (!before) throw new AppError("not_found", "人类成员不存在");
    if (before === "revoked") throw new AppError("bad_request", "成员身份已吊销");

    if (status === "suspended" && before === "active") {
      await assertRemainingWorkspaceHumanOwner(c, workspaceId, subjectOf(principalId));
    }
    if (status !== before) {
      await c.query("update principals set status = $3 where workspace_id = $1 and id = $2", [workspaceId, principalId, status]);
    }
    if (status === "suspended") {
      // Keep login history so reactivation cannot make the member eligible for initial password setup.
      await c.query("update human_sessions set revoked_at = now() where principal_id = $1 and revoked_at is null", [principalId]);
    }
    await recordChange(c, ctx, {
      op: "principal.setStatus", riskClass: 3, nodeId: null,
      payload: { principalId, beforeStatus: before, afterStatus: status },
      inverse: null,
    });
    return { principalId, status };
  },
});
