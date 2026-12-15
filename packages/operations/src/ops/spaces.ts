import type { Sensitivity } from "@syno/db";
import type { PoolClient } from "pg";
import { AppError, keyBetween, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp, type OpContext, type RiskClass } from "../types.js";
import { recordChange } from "../audit.js";
import { lockWorkspaceSetting, accessSubjects, assertTags, SensitivitySchema, TagsSchema, visibleSpaceSql, hasWorkspaceRelation, subjectParams } from "../policy.js";

export interface SpaceView {
  id: string;
  name: string;
  sortKey: string;
  icon: string | null;
  archivedAt: string | null;
  defaultTags: string[];
  defaultSensitivity: Sensitivity;
  createdAt: string;
}

interface SpaceRow {
  id: string;
  name: string;
  sort_key: string;
  icon: string | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  default_tags: string[];
  default_sensitivity: Sensitivity;
  created_at: Date;
}

function toSpaceView(row: SpaceRow): SpaceView {
  return {
    id: row.id,
    name: row.name,
    sortKey: row.sort_key,
    icon: row.icon,
    archivedAt: row.archived_at?.toISOString() ?? null,
    defaultTags: row.default_tags,
    defaultSensitivity: row.default_sensitivity,
    createdAt: row.created_at.toISOString(),
  };
}

const SpaceNameSchema = z.string().min(1).max(200);
const SpaceIconSchema = z.string().max(16).nullable();
const SpaceInput = z.object({ spaceId: z.string().min(1) });
const SpaceOutput = z.object({ space: z.custom<SpaceView>() });
const spaceTarget = ({ spaceId }: z.output<typeof SpaceInput>) => ({ type: "space" as const, id: spaceId });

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
  input: z.object({ includeArchived: z.boolean().default(false) }),
  output: z.object({ spaces: z.array(z.custom<SpaceView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const res = await c.query<SpaceRow>(
      `select s.* from spaces s
        where s.workspace_id = $1
          and ($2::boolean or s.archived_at is null)
          and ${visibleSpaceSql(subjectParams(subjects, 3))}
        order by s.sort_key collate "C", s.id`,
      [ctx.principal.workspace_id, input.includeArchived, ...subjects],
    );
    return { spaces: res.rows.map(toSpaceView) };
  },
});

export const spaceCreate = defineOp({
  name: "space.create",
  title: "创建空间",
  description:
    "创建一个新空间（例如项目、领域、归档）。人类创建者自动成为 owner；" +
    "Agent 创建时仅获得 editor 权限，其人类责任人（owner）自动成为该空间 owner。中风险操作。",
  input: z.object({
    name: SpaceNameSchema,
    icon: SpaceIconSchema.optional(),
    defaultTags: TagsSchema.default([]),
    defaultSensitivity: SensitivitySchema.default("normal"),
  }),
  output: SpaceOutput,
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    await assertTags(c, ctx.principal, ctx.actByPrincipal, input.defaultTags);
    const id = ulid();
    const last = await c.query<{ sort_key: string }>(
      `select sort_key from spaces where workspace_id = $1 and deleted_at is null
        order by sort_key collate "C" desc limit 1`,
      [ctx.principal.workspace_id],
    );
    const sortKey = keyBetween(last.rows[0]?.sort_key ?? null, null);

    const created = await c.query<SpaceRow>(
      `insert into spaces (id, workspace_id, name, sort_key, created_by, default_tags, default_sensitivity, icon)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [id, ctx.principal.workspace_id, input.name, sortKey, ctx.principal.id, input.defaultTags, input.defaultSensitivity, input.icon ?? null],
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


    await recordChange(c, ctx, {
      op: "space.create",
      riskClass: 2,
      nodeId: null,
      payload: { spaceId: id, ...input },
      inverse: { kind: "space.remove", spaceId: id },
    });

    return { space: toSpaceView(created.rows[0]!) };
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
    if (!prev) throw new AppError("not_found", "工作区不存在");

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
    if (!row) throw new AppError("not_found", "工作区不存在");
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
  title: "更新空间设置",
  description: "更新空间名称、图标、排序键、默认标签或默认敏感级别。",
  input: SpaceInput.extend({
    name: SpaceNameSchema.optional(),
    icon: SpaceIconSchema.optional(),
    sortKey: z.string().min(1).max(200).regex(/^[0-9A-Za-z]+$/).optional(),
    defaultTags: TagsSchema.optional(),
    defaultSensitivity: SensitivitySchema.optional(),
  }),
  output: SpaceOutput,
  relation: "owner",
  target: spaceTarget,
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const { spaceId, name, icon, sortKey, defaultTags, defaultSensitivity } = input;
    const workspaceId = ctx.principal.workspace_id;
    const before = await lockSpace(c, workspaceId, spaceId);
    if (!before || before.deleted_at) throw new AppError("not_found", "空间不存在");

    const result = await c.query<SpaceRow>(
      `update spaces set name = $3, icon = $4, sort_key = $5, default_tags = $6, default_sensitivity = $7
        where workspace_id = $1 and id = $2 returning *`,
      [workspaceId, spaceId, name ?? before.name, icon === undefined ? before.icon : icon,
        sortKey ?? before.sort_key, defaultTags ?? before.default_tags, defaultSensitivity ?? before.default_sensitivity],
    );
    await recordChange(c, ctx, {
      op: "space.update", riskClass: 2, nodeId: null, payload: input,
      inverse: null,
    });
    return { space: toSpaceView(result.rows[0]!) };
  },
});

async function lockSpace(c: PoolClient, workspaceId: string, spaceId: string): Promise<SpaceRow | undefined> {
  const result = await c.query<SpaceRow>(
    "select * from spaces where workspace_id = $1 and id = $2 for update",
    [workspaceId, spaceId],
  );
  return result.rows[0];
}

export async function lockSpaceLifecycle(c: PoolClient, workspaceId: string, spaceId: string): Promise<SpaceRow | undefined> {
  await lockWorkspaceSetting(c, workspaceId, "space_lifecycle", true);
  return lockSpace(c, workspaceId, spaceId);
}

// Check while holding the lifecycle lock so concurrent removals cannot both pass.
export async function canDeactivateSpace(c: PoolClient, workspaceId: string, space: SpaceRow): Promise<boolean> {
  if (space.archived_at || space.deleted_at) return true;
  const other = await c.query(
    `select 1 from spaces where workspace_id = $1 and id <> $2
      and archived_at is null and deleted_at is null limit 1`,
    [workspaceId, space.id],
  );
  return other.rowCount === 1;
}

function defineSpaceLifecycleOp(action: "archive" | "restore" | "delete", title: string, description: string, baseRisk: RiskClass) {
  const name = `space.${action}`;
  return defineOp({
    name, title, description,
    input: SpaceInput,
    output: SpaceOutput,
    relation: "owner",
    target: (input) => ({ ...spaceTarget(input), includeDeleted: action === "restore" }),
    baseRisk,
    reversible: false,
    mcp: false,
    humanOnly: true,
    async execute({ spaceId }, ctx, c) {
      const workspaceId = ctx.principal.workspace_id;
      const before = await lockSpaceLifecycle(c, workspaceId, spaceId);
      if (!before) throw new AppError("not_found", "空间不存在");
      if (action === "archive" && before.deleted_at) throw new AppError("not_found", "空间已删除");
      if ((action === "archive" && before.archived_at) || (action === "delete" && before.deleted_at) ||
          (action === "restore" && !before.archived_at && !before.deleted_at)) {
        await recordChange(c, ctx, { op: name, riskClass: baseRisk, nodeId: null, payload: { spaceId, unchanged: true }, inverse: null });
        return { space: toSpaceView(before) };
      }
      if (action !== "restore" && !await canDeactivateSpace(c, workspaceId, before)) {
        throw new AppError("bad_request", "工作区必须至少保留一个活跃空间");
      }

      const updated = await c.query<SpaceRow>(
        `update spaces
            set archived_at = case when $3 = 'archive' then now()
                                   when $3 = 'restore' and deleted_at is null then null else archived_at end,
                deleted_at = case when $3 = 'delete' then now() when $3 = 'restore' then null else deleted_at end
          where workspace_id = $1 and id = $2 returning *`,
        [workspaceId, spaceId, action],
      );
      const after = updated.rows[0]!;
      await recordChange(c, ctx, {
        op: name, riskClass: baseRisk, nodeId: null,
        payload: {
          spaceId,
          before: { archivedAt: before.archived_at, deletedAt: before.deleted_at },
          after: { archivedAt: after.archived_at, deletedAt: after.deleted_at },
        },
        inverse: null,
      });
      return { space: toSpaceView(after) };
    },
  });
}

export const spaceArchive = defineSpaceLifecycleOp("archive", "归档空间", "归档活跃空间。", 2);
export const spaceRestore = defineSpaceLifecycleOp("restore", "恢复空间", "取消归档，或将已删除空间恢复到删除前的状态。", 2);
export const spaceDelete = defineSpaceLifecycleOp("delete", "删除空间", "将空间移入回收站。", 3);

const workspaceTarget = (_input: unknown, ctx: OpContext) =>
  ({ type: "workspace" as const, id: ctx.principal.workspace_id });
const WorkspaceOutput = z.object({ id: z.string(), slug: z.string(), name: z.string(), createdAt: z.string() });

interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  created_at: Date;
}

function toWorkspaceView(row: WorkspaceRow) {
  return { id: row.id, slug: row.slug, name: row.name, createdAt: row.created_at.toISOString() };
}

export const workspaceGet = defineOp({
  name: "workspace.get",
  title: "查询工作区",
  description: "查询当前工作区的基本信息。",
  input: z.object({}),
  output: WorkspaceOutput,
  relation: "viewer",
  target: (_input, ctx) => ({ ...workspaceTarget(_input, ctx), anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    const result = await c.query<WorkspaceRow>(
      "select id, slug, name, created_at from workspaces where id = $1", [ctx.principal.workspace_id],
    );
    const row = result.rows[0];
    if (!row) throw new AppError("not_found", "工作区不存在");
    return toWorkspaceView(row);
  },
});

export const workspaceUpdate = defineOp({
  name: "workspace.update",
  title: "更新工作区",
  description: "修改当前工作区的名称。",
  input: z.object({ name: z.string().trim().min(1).max(200) }),
  output: WorkspaceOutput,
  relation: "owner",
  target: workspaceTarget,
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute({ name }, ctx, c) {
    const workspaceId = ctx.principal.workspace_id;
    const result = await c.query<WorkspaceRow>(
      "update workspaces set name = $2 where id = $1 returning id, slug, name, created_at", [workspaceId, name],
    );
    const row = result.rows[0];
    if (!row) throw new AppError("not_found", "工作区不存在");
    await recordChange(c, ctx, {
      op: "workspace.update", riskClass: 2, nodeId: null, payload: { workspaceId, name },
      inverse: null,
    });
    return toWorkspaceView(row);
  },
});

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
