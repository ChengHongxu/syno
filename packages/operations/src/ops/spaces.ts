import type { Sensitivity } from "@syno/db";
import { AppError, keyBetween, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { lockWorkspaceSetting, accessSubjects, assertTags, SensitivitySchema, TagsSchema, visibleSpaceSql, hasWorkspaceRelation } from "../policy.js";

export interface SpaceView {
  id: string;
  name: string;
  sortKey: string;
  defaultTags: string[];
  defaultSensitivity: Sensitivity;
  createdAt: string;
}

export interface SpaceGuidelineView {
  id: string;
  spaceId: string;
  title: string;
  ruleText: string;
  sourceProposalId: string | null;
  createdBy: string;
  createdByName: string;
  enabled: boolean;
  createdAt: string;
}

export const spaceList = defineOp({
  name: "space.list",
  title: "列出空间",
  description:
    "列出当前身份可访问的空间。空间是组织结构的最小单位，文档与集合都建在空间里。" +
    "不确定内容该放哪里时，先调这个。只读操作。",
  input: z.object({}),
  output: z.object({ spaces: z.array(z.custom<SpaceView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const res = await c.query<{ id: string; name: string; sort_key: string; created_at: Date; default_tags: string[]; default_sensitivity: Sensitivity }>(
      `select s.id, s.name, s.sort_key, s.created_at, s.default_tags, s.default_sensitivity
         from spaces s
        where s.workspace_id = $1
          and ${visibleSpaceSql(subjects.map((_, i) => `$${i + 2}`))}
        order by s.sort_key collate "C"`,
      [ctx.principal.workspace_id, ...subjects],
    );
    return {
      spaces: res.rows.map((r) => ({
        id: r.id,
        name: r.name,
        sortKey: r.sort_key,
        defaultTags: r.default_tags,
        defaultSensitivity: r.default_sensitivity,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const spaceCreate = defineOp({
  name: "space.create",
  title: "创建空间",
  description:
    "创建一个新空间（例如项目、领域、归档）。人类创建者自动成为 owner；" +
    "Agent 创建时仅获得 editor 权限，其人类责任人（owner）自动成为该空间 owner。中风险操作。",
  input: z.object({
    name: z.string().min(1).max(200),
    defaultTags: TagsSchema.default([]),
    defaultSensitivity: SensitivitySchema.default("normal"),
  }),
  output: z.object({ space: z.custom<SpaceView>() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    await assertTags(c, ctx.principal, ctx.actByPrincipal, input.defaultTags);
    const id = ulid();
    const last = await c.query<{ sort_key: string }>(
      "select sort_key from spaces where workspace_id = $1 order by sort_key collate \"C\" desc limit 1",
      [ctx.principal.workspace_id],
    );
    const sortKey = keyBetween(last.rows[0]?.sort_key ?? null, null);

    await c.query(
      `insert into spaces (id, workspace_id, name, sort_key, created_by, default_tags, default_sensitivity)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, ctx.principal.workspace_id, input.name, sortKey, ctx.principal.id, input.defaultTags, input.defaultSensitivity],
    );
    if (ctx.principal.kind === "agent") {
      // 红线约束：Agent 绝不可获得 owner 权限；仅授予 editor，并由其人类 owner 接管空间 owner
      await c.query(
        `insert into grants (id, workspace_id, subject, relation, object, granted_by)
         values ($1,$2,$3,'editor',$4,$5)
         on conflict (subject, relation, object) do nothing`,
        [ulid(), ctx.principal.workspace_id, `principal:${ctx.principal.id}`, `space:${id}`, ctx.principal.id],
      );
      if (ctx.principal.owner_id) {
        await c.query(
          `insert into grants (id, workspace_id, subject, relation, object, granted_by)
           values ($1,$2,$3,'owner',$4,$5)
           on conflict (subject, relation, object) do nothing`,
          [ulid(), ctx.principal.workspace_id, `principal:${ctx.principal.owner_id}`, `space:${id}`, ctx.principal.id],
        );
      }
    } else {
      await c.query(
        `insert into grants (id, workspace_id, subject, relation, object, granted_by)
         values ($1,$2,$3,'owner',$4,$5)
         on conflict (subject, relation, object) do nothing`,
        [ulid(), ctx.principal.workspace_id, `principal:${ctx.principal.id}`, `space:${id}`, ctx.principal.id],
      );
    }


    const change = await recordChange(c, ctx, {
      op: "space.create",
      riskClass: 2,
      nodeId: null,
      payload: { spaceId: id, ...input },
      inverse: { kind: "space.remove", spaceId: id },
    });

    return {
      space: { id, ...input, sortKey, createdAt: change.created_at.toISOString() },
    };
  },
});

/** 工作区全局 Agent 急停开关（Kill Switch / Freeze Switch） */
export const workspaceSetAgentsFrozen = defineOp({
  name: "workspace.setAgentsFrozen",
  title: "设置工作区 Agent 全局急停开关",
  description:
    "开启或解除当前工作区的 Agent 全局急停冻结开关。开启后，本工作区内所有 Agent 的一切写操作（含提案提交）将被立即拦截拒绝；人类操作不受影响。",
  input: z.object({
    frozen: z.boolean().describe("true 表示立即冻结全部 Agent 写入，false 表示解除冻结"),
    reason: z.string().trim().max(500).optional().describe("可选：开启或解除急停的原因说明"),
  }),
  output: z.object({
    workspaceId: z.string(),
    agentsFrozen: z.boolean(),
    frozenAt: z.string().nullable(),
    frozenBy: z.string().nullable(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 3,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    await lockWorkspaceSetting(c, ctx.principal.workspace_id, "agents_frozen", true);
    const prevRes = await c.query<{ agents_frozen: boolean }>(
      "select agents_frozen from workspaces where id = $1",
      [ctx.principal.workspace_id],
    );
    const prev = prevRes.rows[0];
    if (!prev) throw new AppError("not_found", "工作空间不存在");

    const updated = await c.query<{
      agents_frozen: boolean;
      agents_frozen_at: Date | null;
      agents_frozen_by: string | null;
    }>(
      `update workspaces
          set agents_frozen = $2,
              agents_frozen_at = case when $2 then now() else null end,
              agents_frozen_by = case when $2 then $3 else null end
        where id = $1
        returning agents_frozen, agents_frozen_at, agents_frozen_by`,
      [ctx.principal.workspace_id, input.frozen, ctx.principal.id],
    );
    const row = updated.rows[0]!;

    await recordChange(c, ctx, {
      op: "workspace.setAgentsFrozen",
      riskClass: 3,
      nodeId: null,
      payload: {
        workspaceId: ctx.principal.workspace_id,
        beforeFrozen: prev.agents_frozen,
        afterFrozen: row.agents_frozen,
        reason: input.reason ?? null,
      },
      inverse: {
        kind: "workspace.setAgentsFrozen",
        frozen: prev.agents_frozen,
      },
    });

    return {
      workspaceId: ctx.principal.workspace_id,
      agentsFrozen: row.agents_frozen,
      frozenAt: row.agents_frozen_at ? row.agents_frozen_at.toISOString() : null,
      frozenBy: row.agents_frozen_by,
    };
  },
});

export const workspaceGetAgentsFrozen = defineOp({
  name: "workspace.getAgentsFrozen",
  title: "查询工作区 Agent 急停状态",
  description: "查询当前工作区是否启用了 Agent 全局急停冻结开关。只读操作。",
  input: z.object({}),
  output: z.object({
    workspaceId: z.string(),
    agentsFrozen: z.boolean(),
    frozenAt: z.string().nullable(),
    frozenBy: z.string().nullable(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    const res = await c.query<{
      agents_frozen: boolean;
      agents_frozen_at: Date | null;
      agents_frozen_by: string | null;
    }>(
      "select agents_frozen, agents_frozen_at, agents_frozen_by from workspaces where id = $1",
      [ctx.principal.workspace_id],
    );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "工作空间不存在");
    return {
      workspaceId: ctx.principal.workspace_id,
      agentsFrozen: row.agents_frozen,
      frozenAt: row.agents_frozen_at ? row.agents_frozen_at.toISOString() : null,
      frozenBy: row.agents_frozen_by,
    };
  },
});

/** 空间协作准则：创建持久协作规则供人类与进入该空间的 Agent 遵守 */
export const spaceAddGuideline = defineOp({
  name: "space.addGuideline",
  title: "添加空间协作准则",
  description:
    "在指定空间内添加一条持久化协作准则（团队风格、禁区或由历史提案驳回沉淀的规范），供进入该空间的 Agent 自动读取并遵守。仅人类可添加。",
  input: z.object({
    spaceId: z.string().min(1),
    title: z.string().trim().min(1).max(200),
    ruleText: z.string().trim().min(1).max(4000),
    sourceProposalId: z.string().min(1).optional(),
  }),
  output: z.object({ guideline: z.custom<SpaceGuidelineView>() }),
  relation: "editor",
  target: (input) => ({ type: "space", id: input.spaceId }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const spRes = await c.query<{ id: string }>(
      "select id from spaces where id = $1 and workspace_id = $2",
      [input.spaceId, ctx.principal.workspace_id],
    );
    if (!spRes.rows[0]) throw new AppError("not_found", "空间不存在");

    if (input.sourceProposalId) {
      const pRes = await c.query<{ id: string }>(
        "select id from proposals where id = $1 and workspace_id = $2",
        [input.sourceProposalId, ctx.principal.workspace_id],
      );
      if (!pRes.rows[0]) throw new AppError("not_found", "关联来源提案不存在");
    }

    const id = ulid();
    const ins = await c.query<{ created_at: Date }>(
      `insert into space_guidelines
         (id, workspace_id, space_id, title, rule_text, source_proposal_id, created_by, enabled)
       values ($1, $2, $3, $4, $5, $6, $7, true)
       returning created_at`,
      [
        id,
        ctx.principal.workspace_id,
        input.spaceId,
        input.title,
        input.ruleText,
        input.sourceProposalId ?? null,
        ctx.principal.id,
      ],
    );

    await recordChange(c, ctx, {
      op: "space.addGuideline",
      riskClass: 1,
      nodeId: null,
      payload: {
        guidelineId: id,
        spaceId: input.spaceId,
        title: input.title,
        ruleText: input.ruleText,
        sourceProposalId: input.sourceProposalId ?? null,
      },
      inverse: { kind: "space.deleteGuideline", spaceId: input.spaceId, guidelineId: id },
    });

    return {
      guideline: {
        id,
        spaceId: input.spaceId,
        title: input.title,
        ruleText: input.ruleText,
        sourceProposalId: input.sourceProposalId ?? null,
        createdBy: ctx.principal.id,
        createdByName: ctx.principal.display_name,
        enabled: true,
        createdAt: ins.rows[0]!.created_at.toISOString(),
      },
    };
  },
});

export const spaceListGuidelines = defineOp({
  name: "space.listGuidelines",
  title: "查询空间协作准则",
  description:
    "列出指定空间内当前生效的协作准则（人类与 Agent 均可调用）。Agent 在开始修改某空间文档前应先读取该空间准则以免触犯团队约定。只读操作。",
  input: z.object({
    spaceId: z.string().min(1),
    includeDisabled: z.boolean().default(false),
  }),
  output: z.object({ guidelines: z.array(z.custom<SpaceGuidelineView>()) }),
  relation: "viewer",
  target: (input) => ({ type: "space", id: input.spaceId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<{
      id: string;
      space_id: string;
      title: string;
      rule_text: string;
      source_proposal_id: string | null;
      created_by: string;
      created_by_name: string | null;
      enabled: boolean;
      created_at: Date;
    }>(
      `select g.id, g.space_id, g.title, g.rule_text, g.source_proposal_id,
              g.created_by, coalesce(p.display_name, '未知成员') as created_by_name,
              g.enabled, g.created_at
         from space_guidelines g
         left join principals p on p.id = g.created_by
        where g.workspace_id = $1
          and g.space_id = $2
          and ($3::boolean = true or g.enabled = true)
        order by g.created_at desc`,
      [ctx.principal.workspace_id, input.spaceId, input.includeDisabled],
    );
    return {
      guidelines: res.rows.map((r) => ({
        id: r.id,
        spaceId: r.space_id,
        title: r.title,
        ruleText: r.rule_text,
        sourceProposalId: r.source_proposal_id,
        createdBy: r.created_by,
        createdByName: r.created_by_name ?? "未知成员",
        enabled: r.enabled,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const spaceDeleteGuideline = defineOp({
  name: "space.deleteGuideline",
  title: "停用或删除空间协作准则",
  description: "停用指定空间内的一条协作准则（不再展示于生效规则列表）。仅人类可操作。",
  input: z.object({
    spaceId: z.string().min(1),
    guidelineId: z.string().min(1),
  }),
  output: z.object({ deleted: z.boolean(), guidelineId: z.string() }),
  relation: "editor",
  target: (input) => ({ type: "space", id: input.spaceId }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const res = await c.query<{ id: string; title: string; enabled: boolean }>(
      `update space_guidelines
          set enabled = false
        where id = $1 and workspace_id = $2 and space_id = $3 and enabled = true
        returning id, title, enabled`,
      [input.guidelineId, ctx.principal.workspace_id, input.spaceId],
    );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "协作准则不存在或已停用");

    await recordChange(c, ctx, {
      op: "space.deleteGuideline",
      riskClass: 1,
      nodeId: null,
      payload: {
        spaceId: input.spaceId,
        guidelineId: input.guidelineId,
        title: row.title,
      },
      inverse: { kind: "space.enableGuideline", spaceId: input.spaceId, guidelineId: input.guidelineId },
    });

    return { deleted: true, guidelineId: input.guidelineId };
  },
});

export const spaceUpdate = defineOp({
  name: "space.update",
  title: "Update space defaults",
  description: "Set the default tags and sensitivity for nodes in a space.",
  input: z.object({ spaceId: z.string(), defaultTags: TagsSchema.optional(), defaultSensitivity: SensitivitySchema.optional() }),
  output: z.object({ space: z.custom<SpaceView>() }),
  relation: "owner",
  target: (input) => ({ type: "space", id: input.spaceId }),
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    // The space_tags_epoch trigger bumps the workspace grant epoch when a default changes.
    const result = await c.query<{ id: string; name: string; sort_key: string; default_tags: string[]; default_sensitivity: Sensitivity; created_at: Date }>(
      `update spaces set default_tags = coalesce($2, default_tags),
          default_sensitivity = coalesce($3, default_sensitivity) where id = $1 returning *`,
      [input.spaceId, input.defaultTags ?? null, input.defaultSensitivity ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new AppError("not_found", "空间不存在");
    await recordChange(c, ctx, { op: "space.update", riskClass: 2, nodeId: null, payload: input, inverse: null });
    return { space: { id: row.id, name: row.name, sortKey: row.sort_key, defaultTags: row.default_tags,
      defaultSensitivity: row.default_sensitivity, createdAt: row.created_at.toISOString() } };
  },
});

const workspaceTarget = (_input: unknown, ctx: import("../types.js").OpContext) =>
  ({ type: "workspace" as const, id: ctx.principal.workspace_id });
const automationPolicyOutput = z.object({ workspaceId: z.string(), scheduledDispatchEnabled: z.boolean() });

export const workspaceGetAutomationPolicy = defineOp({
  name: "workspace.getAutomationPolicy",
  title: "Read scheduled dispatch policy",
  description: "Read whether scheduled agent dispatch is enabled.",
  input: z.object({}), output: automationPolicyOutput.extend({ canManage: z.boolean() }),
  relation: "viewer", target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0, reversible: false, mcp: false,
  async execute(_input, ctx, c) {
    const workspaceId = ctx.principal.workspace_id;
    const result = await c.query<{ scheduled_dispatch_enabled: boolean }>("select scheduled_dispatch_enabled from workspaces where id = $1", [workspaceId]);
    const canManage = ctx.principal.kind === "human" && await hasWorkspaceRelation(c, ctx.principal, "owner")
      && (!ctx.actByPrincipal || await hasWorkspaceRelation(c, ctx.actByPrincipal, "owner"));
    return { workspaceId, scheduledDispatchEnabled: result.rows[0]!.scheduled_dispatch_enabled, canManage };
  },
});

export const workspaceSetAutomationPolicy = defineOp({
  name: "workspace.setAutomationPolicy",
  title: "Set scheduled dispatch policy",
  description: "Enable or disable scheduled agent dispatch.",
  input: z.object({ scheduledDispatchEnabled: z.boolean() }), output: automationPolicyOutput,
  relation: "owner", target: workspaceTarget, baseRisk: 2, reversible: true, mcp: false, humanOnly: true,
  async execute(input, ctx, c) {
    const workspaceId = ctx.principal.workspace_id;
    await lockWorkspaceSetting(c, workspaceId, "scheduled_dispatch_enabled", true);
    const previous = await c.query<{ scheduled_dispatch_enabled: boolean }>("select scheduled_dispatch_enabled from workspaces where id = $1", [workspaceId]);
    await c.query("update workspaces set scheduled_dispatch_enabled = $2 where id = $1", [workspaceId, input.scheduledDispatchEnabled]);
    await recordChange(c, ctx, {
      op: "workspace.setAutomationPolicy", riskClass: 2, nodeId: null, payload: input,
      inverse: { kind: "workspace.setAutomationPolicy", scheduledDispatchEnabled: previous.rows[0]!.scheduled_dispatch_enabled },
    });
    return { workspaceId, scheduledDispatchEnabled: input.scheduledDispatchEnabled };
  },
});
