/**
 * Phase 3 用户自定义 Prompt / Skill 库（custom_prompts）。
 *
 * 人机同源：人类在 UI 中维护的 Prompt 模板，同步暴露给 MCP `prompts/list` 与 `prompts/get`。
 */
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { assertAccess, subjectOf } from "../policy.js";
import { renderTemplateVariables } from "./templates.js";

export interface CustomPromptArgumentDef {
  name: string;
  description: string;
  required: boolean;
}

export interface CustomPromptView {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  slug: string;
  title: string;
  description: string;
  template: string;
  arguments: CustomPromptArgumentDef[];
  defaultAgentId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface CustomPromptRow {
  id: string;
  workspace_id: string;
  space_id: string | null;
  slug: string;
  title: string;
  description: string;
  template: string;
  arguments: unknown;
  default_agent_id: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const PromptArgumentSchema = z.object({
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(300).default(""),
  required: z.boolean().default(false),
});

const CustomPromptViewSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  spaceId: z.string().nullable(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  template: z.string(),
  arguments: z.array(PromptArgumentSchema),
  defaultAgentId: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function normalizePromptArgs(raw: unknown): CustomPromptArgumentDef[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomPromptArgumentDef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      description: typeof obj.description === "string" ? obj.description : "",
      required: Boolean(obj.required),
    });
  }
  return out;
}

function toPromptView(r: CustomPromptRow): CustomPromptView {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    spaceId: r.space_id,
    slug: r.slug,
    title: r.title,
    description: r.description,
    template: r.template,
    arguments: normalizePromptArgs(r.arguments),
    defaultAgentId: r.default_agent_id,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

export const promptList = defineOp({
  name: "prompt.list",
  title: "列出自定义 Prompt 库",
  description: "列出当前工作空间或指定空间内可访问的用户自定义 Prompt / Skill 模板。",
  input: z.object({
    spaceId: z.string().min(1).optional(),
  }),
  output: z.object({
    prompts: z.array(CustomPromptViewSchema),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const subject = subjectOf(ctx.principal.id);

    if (input.spaceId) {
      await assertAccess(c, ctx.principal, "viewer", { type: "space", id: input.spaceId });
      const res = await c.query<CustomPromptRow>(
        `select * from custom_prompts
          where workspace_id = $1
            and (space_id is null or space_id = $2)
          order by case when space_id = $2 then 0 else 1 end, updated_at desc`,
        [wsId, input.spaceId],
      );
      return { prompts: res.rows.map(toPromptView) };
    }

    const res = await c.query<CustomPromptRow>(
      `select p.* from custom_prompts p
        where p.workspace_id = $1
          and (
            p.space_id is null
            or exists (
              select 1 from grants g
               where g.workspace_id = p.workspace_id
                 and g.subject = $2
                 and g.object = any(array['workspace:' || p.workspace_id, 'space:' || p.space_id])
                 and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
                 and (g.expires_at is null or g.expires_at > now())
            )
          )
        order by p.updated_at desc`,
      [wsId, subject],
    );
    return { prompts: res.rows.map(toPromptView) };
  },
});

export const promptCreate = defineOp({
  name: "prompt.create",
  title: "创建自定义 Prompt",
  description:
    "在工作空间或指定空间中新建一条自定义 Prompt / Skill 模板；保存后自动同步出现在 MCP prompts/list 中。",
  input: z.object({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "slug 仅允许字母、数字、下划线和连字符"),
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    spaceId: z.string().min(1).optional(),
    template: z.string().min(1).max(50_000),
    arguments: z.array(PromptArgumentSchema).max(30).default([]),
    defaultAgentId: z.string().min(1).nullable().optional(),
  }),
  output: z.object({
    prompt: CustomPromptViewSchema,
  }),
  relation: "editor",
  target: (input, ctx) =>
    input.spaceId
      ? { type: "space", id: input.spaceId }
      : { type: "workspace", id: ctx.principal.workspace_id },
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    if (input.spaceId) {
      const sp = await c.query<{ id: string }>(
        "select id from spaces where id = $1 and workspace_id = $2",
        [input.spaceId, wsId],
      );
      if (!sp.rows[0]) throw new AppError("not_found", "目标空间不存在");
    }

    if (input.defaultAgentId) {
      const ag = await c.query<{ id: string }>(
        "select id from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
        [input.defaultAgentId, wsId],
      );
      if (!ag.rows[0]) throw new AppError("not_found", "指定的默认 Agent 不存在");
    }

    const id = ulid();
    const args = normalizePromptArgs(input.arguments);
    let row: CustomPromptRow;
    try {
      const res = await c.query<CustomPromptRow>(
        `insert into custom_prompts
          (id, workspace_id, space_id, slug, title, description, template, arguments, default_agent_id, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
         returning *`,
        [
          id,
          wsId,
          input.spaceId ?? null,
          input.slug,
          input.title,
          input.description,
          input.template,
          JSON.stringify(args),
          input.defaultAgentId ?? null,
          ctx.principal.id,
        ],
      );
      row = res.rows[0]!;
    } catch (err: unknown) {
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === "23505") {
        throw new AppError("conflict", `Prompt slug「${input.slug}」在当前工作空间已存在`);
      }
      throw err;
    }

    await recordChange(c, ctx, {
      op: "prompt.create",
      riskClass: 1,
      nodeId: null,
      payload: {
        promptId: id,
        slug: input.slug,
        title: input.title,
        spaceId: input.spaceId ?? null,
      },
      inverse: null,
    });

    return { prompt: toPromptView(row) };
  },
});

export const promptUpdate = defineOp({
  name: "prompt.update",
  title: "更新自定义 Prompt",
  description: "修改自定义 Prompt 的标题、描述、正文模板、参数列表或默认推荐 Agent。",
  input: z.object({
    promptId: z.string().min(1),
    title: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).optional(),
    template: z.string().min(1).max(50_000).optional(),
    arguments: z.array(PromptArgumentSchema).max(30).optional(),
    defaultAgentId: z.string().min(1).nullable().optional(),
  }),
  output: z.object({
    prompt: CustomPromptViewSchema,
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<CustomPromptRow>(
      "select * from custom_prompts where id = $1 and workspace_id = $2",
      [input.promptId, wsId],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "自定义 Prompt 不存在");

    await assertAccess(
      c,
      ctx.principal,
      "editor",
      cur.space_id ? { type: "space", id: cur.space_id } : { type: "workspace", id: wsId },
    );

    const nextDefaultAgent =
      input.defaultAgentId !== undefined ? input.defaultAgentId : cur.default_agent_id;
    if (nextDefaultAgent) {
      const ag = await c.query<{ id: string }>(
        "select id from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
        [nextDefaultAgent, wsId],
      );
      if (!ag.rows[0]) throw new AppError("not_found", "指定的默认 Agent 不存在");
    }

    const nextArgs =
      input.arguments !== undefined
        ? normalizePromptArgs(input.arguments)
        : normalizePromptArgs(cur.arguments);

    const updated = await c.query<CustomPromptRow>(
      `update custom_prompts
          set title = $3,
              description = $4,
              template = $5,
              arguments = $6::jsonb,
              default_agent_id = $7,
              updated_at = now()
        where id = $1 and workspace_id = $2
        returning *`,
      [
        cur.id,
        wsId,
        input.title ?? cur.title,
        input.description ?? cur.description,
        input.template ?? cur.template,
        JSON.stringify(nextArgs),
        nextDefaultAgent,
      ],
    );

    await recordChange(c, ctx, {
      op: "prompt.update",
      riskClass: 1,
      nodeId: null,
      payload: { promptId: cur.id, slug: cur.slug, title: input.title ?? cur.title },
      inverse: null,
    });

    return { prompt: toPromptView(updated.rows[0]!) };
  },
});

export const promptDelete = defineOp({
  name: "prompt.delete",
  title: "删除自定义 Prompt",
  description: "删除一条自定义 Prompt 模板。",
  input: z.object({
    promptId: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<CustomPromptRow>(
      "select * from custom_prompts where id = $1 and workspace_id = $2",
      [input.promptId, wsId],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "自定义 Prompt 不存在");

    await assertAccess(
      c,
      ctx.principal,
      "editor",
      cur.space_id ? { type: "space", id: cur.space_id } : { type: "workspace", id: wsId },
    );

    await c.query("delete from custom_prompts where id = $1 and workspace_id = $2", [
      cur.id,
      wsId,
    ]);

    await recordChange(c, ctx, {
      op: "prompt.delete",
      riskClass: 2,
      nodeId: null,
      payload: { promptId: cur.id, slug: cur.slug, title: cur.title },
      inverse: null,
    });

    return { deleted: true };
  },
});

export const promptRender = defineOp({
  name: "prompt.render",
  title: "渲染自定义 Prompt",
  description: "按 promptId 或 slug 查找自定义 Prompt，校验必填参数并渲染变量占位符返回最终文本。",
  input: z.object({
    promptId: z.string().min(1).optional(),
    slug: z.string().trim().min(1).optional(),
    args: z.record(z.string(), z.string()).default({}),
  }),
  output: z.object({
    prompt: CustomPromptViewSchema,
    renderedText: z.string(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    if (!input.promptId && !input.slug) {
      throw new AppError("bad_request", "promptId 与 slug 至少提供一个");
    }
    const wsId = ctx.principal.workspace_id;
    const res = input.promptId
      ? await c.query<CustomPromptRow>(
          "select * from custom_prompts where id = $1 and workspace_id = $2",
          [input.promptId, wsId],
        )
      : await c.query<CustomPromptRow>(
          "select * from custom_prompts where slug = $1 and workspace_id = $2",
          [input.slug!, wsId],
        );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "自定义 Prompt 不存在");

    if (row.space_id) {
      await assertAccess(c, ctx.principal, "viewer", { type: "space", id: row.space_id });
    }

    const view = toPromptView(row);
    for (const argDef of view.arguments) {
      if (argDef.required) {
        const val = input.args[argDef.name];
        if (val === undefined || val.trim() === "") {
          throw new AppError("bad_request", `Prompt「${view.slug}」缺少必填参数: ${argDef.name}`);
        }
      }
    }

    const vars: Record<string, string> = {
      author: ctx.principal.display_name,
      ...input.args,
    };
    const renderedText = renderTemplateVariables(view.template, vars);

    return { prompt: view, renderedText };
  },
});
