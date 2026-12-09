/**
 * Phase 3 工作区/空间页面模板（workspace_templates）与变量插值引擎。
 *
 * 支持 {{date}} / {{time}} / {{author}} / {{space}} / {{title}} 及任意自定义 {{key}} 变量替换。
 */
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { markdownToInput } from "@syno/editor";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { assertAccess, subjectOf } from "../policy.js";
import type { NodeView } from "./nodes.js";

export interface TemplateVariableDef {
  name: string;
  label?: string;
  defaultValue?: string;
  required?: boolean;
}

export interface WorkspaceTemplateView {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  name: string;
  description: string;
  icon: string;
  scope: "page" | "subtree";
  contentMd: string;
  defaultProps: Record<string, unknown>;
  variables: TemplateVariableDef[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface WorkspaceTemplateRow {
  id: string;
  workspace_id: string;
  space_id: string | null;
  name: string;
  description: string;
  icon: string;
  scope: "page" | "subtree";
  content_md: string;
  default_props: Record<string, unknown> | null;
  variables: unknown;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const TemplateVariableInputSchema = z.union([
  z.string().trim().min(1).max(64),
  z.object({
    name: z.string().trim().min(1).max(64),
    label: z.string().trim().max(120).optional(),
    defaultValue: z.string().max(500).optional(),
    required: z.boolean().optional(),
  }),
]);

const TemplateVariableViewSchema = z.object({
  name: z.string(),
  label: z.string().optional(),
  defaultValue: z.string().optional(),
  required: z.boolean().optional(),
});

const WorkspaceTemplateViewSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  spaceId: z.string().nullable(),
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  scope: z.enum(["page", "subtree"]),
  contentMd: z.string(),
  defaultProps: z.record(z.string(), z.unknown()),
  variables: z.array(TemplateVariableViewSchema),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function normalizeVariables(raw: unknown): TemplateVariableDef[] {
  if (!Array.isArray(raw)) return [];
  const out: TemplateVariableDef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string") {
      const name = item.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({ name });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        ...(typeof obj.label === "string" && obj.label.trim() ? { label: obj.label.trim() } : {}),
        ...(typeof obj.defaultValue === "string" ? { defaultValue: obj.defaultValue } : {}),
        ...(typeof obj.required === "boolean" ? { required: obj.required } : {}),
      });
    }
  }
  return out;
}

function toTemplateView(r: WorkspaceTemplateRow): WorkspaceTemplateView {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    spaceId: r.space_id,
    name: r.name,
    description: r.description,
    icon: r.icon,
    scope: r.scope,
    contentMd: r.content_md,
    defaultProps:
      r.default_props && typeof r.default_props === "object" && !Array.isArray(r.default_props)
        ? r.default_props
        : {},
    variables: normalizeVariables(r.variables),
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/**
 * 纯函数模板变量插值：
 * 替换 `{{date}}`、`{{time}}`、`{{author}}`、`{{space}}`、`{{title}}` 及任意自定义 `{{key}}` 占位符。
 * 未提供且非内置的占位符原样保留。
 */
export function renderTemplateVariables(
  text: string,
  vars: Record<string, string>,
): string {
  const now = new Date();
  const iso = now.toISOString();
  const defaults: Record<string, string> = {
    date: iso.slice(0, 10),
    time: iso.slice(11, 16),
    datetime: iso,
  };
  return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined) {
      return vars[key]!;
    }
    if (Object.prototype.hasOwnProperty.call(defaults, key)) {
      return defaults[key]!;
    }
    return match;
  });
}

function interpolatePropValue(val: unknown, vars: Record<string, string>): unknown {
  if (typeof val === "string") {
    return renderTemplateVariables(val, vars);
  }
  if (Array.isArray(val)) {
    return val.map((item) => interpolatePropValue(item, vars));
  }
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = interpolatePropValue(v, vars);
    }
    return out;
  }
  return val;
}

export const templateList = defineOp({
  name: "template.list",
  title: "列出页面模板",
  description:
    "列出当前工作空间或指定空间下可用的页面模板（包含工作空间全局模板与当前空间专属模板），严格按空间权限过滤。",
  input: z.object({
    spaceId: z.string().min(1).optional(),
  }),
  output: z.object({
    templates: z.array(WorkspaceTemplateViewSchema),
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
      const res = await c.query<WorkspaceTemplateRow>(
        `select * from workspace_templates
          where workspace_id = $1
            and (space_id is null or space_id = $2)
          order by case when space_id = $2 then 0 else 1 end, updated_at desc`,
        [wsId, input.spaceId],
      );
      return { templates: res.rows.map(toTemplateView) };
    }

    const res = await c.query<WorkspaceTemplateRow>(
      `select t.* from workspace_templates t
        where t.workspace_id = $1
          and (
            t.space_id is null
            or exists (
              select 1 from grants g
               where g.workspace_id = t.workspace_id
                 and g.subject = $2
                 and g.object = any(array['workspace:' || t.workspace_id, 'space:' || t.space_id])
                 and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
                 and (g.expires_at is null or g.expires_at > now())
            )
          )
        order by t.updated_at desc`,
      [wsId, subject],
    );
    return { templates: res.rows.map(toTemplateView) };
  },
});

export const templateCreate = defineOp({
  name: "template.create",
  title: "创建页面模板",
  description:
    "创建一个支持 {{date}} / {{time}} / {{author}} / {{space}} / {{title}} 及自定义变量插值的页面模板，可绑定到指定空间或整个工作空间。",
  input: z.object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    icon: z.string().trim().min(1).max(40).default("file-text"),
    spaceId: z.string().min(1).optional(),
    scope: z.enum(["page", "subtree"]).default("page"),
    contentMd: z.string().max(100_000).default(""),
    defaultProps: z.record(z.string(), z.unknown()).default({}),
    variables: z.array(TemplateVariableInputSchema).max(50).default([]),
  }),
  output: z.object({
    template: WorkspaceTemplateViewSchema,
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

    const id = ulid();
    const vars = normalizeVariables(input.variables);
    const res = await c.query<WorkspaceTemplateRow>(
      `insert into workspace_templates
        (id, workspace_id, space_id, name, description, icon, scope, content_md, default_props, variables, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11)
       returning *`,
      [
        id,
        wsId,
        input.spaceId ?? null,
        input.name,
        input.description,
        input.icon,
        input.scope,
        input.contentMd,
        JSON.stringify(input.defaultProps),
        JSON.stringify(vars),
        ctx.principal.id,
      ],
    );
    const row = res.rows[0]!;

    await recordChange(c, ctx, {
      op: "template.create",
      riskClass: 1,
      nodeId: null,
      payload: {
        templateId: id,
        spaceId: input.spaceId ?? null,
        name: input.name,
        scope: input.scope,
      },
      inverse: null,
    });

    return { template: toTemplateView(row) };
  },
});

export const templateUpdate = defineOp({
  name: "template.update",
  title: "更新页面模板",
  description: "修改现有页面模板的名称、说明、图标、Markdown 正文、默认属性或变量声明。",
  input: z.object({
    templateId: z.string().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).optional(),
    icon: z.string().trim().min(1).max(40).optional(),
    scope: z.enum(["page", "subtree"]).optional(),
    contentMd: z.string().max(100_000).optional(),
    defaultProps: z.record(z.string(), z.unknown()).optional(),
    variables: z.array(TemplateVariableInputSchema).max(50).optional(),
  }),
  output: z.object({
    template: WorkspaceTemplateViewSchema,
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<WorkspaceTemplateRow>(
      "select * from workspace_templates where id = $1 and workspace_id = $2",
      [input.templateId, wsId],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "页面模板不存在");

    await assertAccess(
      c,
      ctx.principal,
      "editor",
      cur.space_id ? { type: "space", id: cur.space_id } : { type: "workspace", id: wsId },
    );

    const nextVars =
      input.variables !== undefined ? normalizeVariables(input.variables) : normalizeVariables(cur.variables);
    const nextProps = input.defaultProps !== undefined ? input.defaultProps : (cur.default_props ?? {});

    const updated = await c.query<WorkspaceTemplateRow>(
      `update workspace_templates
          set name = $3,
              description = $4,
              icon = $5,
              scope = $6,
              content_md = $7,
              default_props = $8::jsonb,
              variables = $9::jsonb,
              updated_at = now()
        where id = $1 and workspace_id = $2
        returning *`,
      [
        cur.id,
        wsId,
        input.name ?? cur.name,
        input.description ?? cur.description,
        input.icon ?? cur.icon,
        input.scope ?? cur.scope,
        input.contentMd ?? cur.content_md,
        JSON.stringify(nextProps),
        JSON.stringify(nextVars),
      ],
    );

    await recordChange(c, ctx, {
      op: "template.update",
      riskClass: 1,
      nodeId: null,
      payload: {
        templateId: cur.id,
        spaceId: cur.space_id,
        name: input.name ?? cur.name,
      },
      inverse: null,
    });

    return { template: toTemplateView(updated.rows[0]!) };
  },
});

export const templateDelete = defineOp({
  name: "template.delete",
  title: "删除页面模板",
  description: "删除一条页面模板定义。",
  input: z.object({
    templateId: z.string().min(1),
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
    const curRes = await c.query<WorkspaceTemplateRow>(
      "select * from workspace_templates where id = $1 and workspace_id = $2",
      [input.templateId, wsId],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "页面模板不存在");

    await assertAccess(
      c,
      ctx.principal,
      "editor",
      cur.space_id ? { type: "space", id: cur.space_id } : { type: "workspace", id: wsId },
    );

    await c.query("delete from workspace_templates where id = $1 and workspace_id = $2", [
      cur.id,
      wsId,
    ]);

    await recordChange(c, ctx, {
      op: "template.delete",
      riskClass: 2,
      nodeId: null,
      payload: { templateId: cur.id, spaceId: cur.space_id, name: cur.name },
      inverse: null,
    });

    return { deleted: true };
  },
});

export const templateInstantiate = defineOp({
  name: "template.instantiate",
  title: "从模板创建页面",
  description:
    "根据指定页面模板实例化一篇新文档，自动替换标题、Markdown 正文与默认属性中的 {{date}} / {{time}} / {{author}} / {{space}} / {{title}} 及自定义变量。",
  input: z.object({
    templateId: z.string().min(1),
    spaceId: z.string().min(1),
    parentId: z.string().min(1).optional(),
    title: z.string().max(500).optional(),
    variables: z.record(z.string(), z.string()).default({}),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
  }),
  relation: "editor",
  target: (input) =>
    input.parentId ? { type: "node", id: input.parentId } : { type: "space", id: input.spaceId },
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const tplRes = await c.query<WorkspaceTemplateRow>(
      "select * from workspace_templates where id = $1 and workspace_id = $2",
      [input.templateId, wsId],
    );
    const tpl = tplRes.rows[0];
    if (!tpl) throw new AppError("not_found", "页面模板不存在");

    if (tpl.space_id) {
      await assertAccess(c, ctx.principal, "viewer", { type: "space", id: tpl.space_id });
    }

    const spRes = await c.query<{ id: string; name: string }>(
      "select id, name from spaces where id = $1 and workspace_id = $2",
      [input.spaceId, wsId],
    );
    const targetSpace = spRes.rows[0];
    if (!targetSpace) throw new AppError("not_found", "目标空间不存在");

    const declaredVars = normalizeVariables(tpl.variables);
    const mergedVars: Record<string, string> = {};
    for (const v of declaredVars) {
      if (v.defaultValue !== undefined) {
        mergedVars[v.name] = v.defaultValue;
      }
    }

    const nowIso = new Date().toISOString();
    mergedVars["date"] = nowIso.slice(0, 10);
    mergedVars["time"] = nowIso.slice(11, 16);
    mergedVars["author"] = ctx.principal.display_name;
    mergedVars["space"] = targetSpace.name;

    for (const [k, v] of Object.entries(input.variables)) {
      mergedVars[k] = v;
    }

    for (const v of declaredVars) {
      if (v.required && (mergedVars[v.name] === undefined || mergedVars[v.name] === "")) {
        throw new AppError("bad_request", `模板缺少必填变量: ${v.name}`);
      }
    }

    const rawTitle = input.title !== undefined && input.title.trim() ? input.title : tpl.name;
    const renderedTitle = renderTemplateVariables(rawTitle, mergedVars);
    const fullVars: Record<string, string> = {
      ...mergedVars,
      title: mergedVars["title"] && input.title === undefined ? mergedVars["title"] : renderedTitle,
    };

    const renderedMd = renderTemplateVariables(tpl.content_md, fullVars);
    const renderedProps = interpolatePropValue(
      tpl.default_props && typeof tpl.default_props === "object" && !Array.isArray(tpl.default_props)
        ? tpl.default_props
        : {},
      fullVars,
    ) as Record<string, unknown>;

    const blocks = renderedMd.trim() ? markdownToInput(renderedMd) : [];
    if (!ctx.runOp) {
      throw new AppError("internal", "缺少内部操作执行器 runOp");
    }

    const created = (await ctx.runOp(
      "node.create",
      {
        spaceId: input.spaceId,
        parentId: input.parentId,
        type: "doc",
        title: renderedTitle,
        blocks,
        props: renderedProps,
      },
      ctx,
      c,
    )) as { node: NodeView };

    await recordChange(c, ctx, {
      op: "template.instantiate",
      riskClass: 1,
      nodeId: created.node.id,
      payload: {
        templateId: tpl.id,
        templateName: tpl.name,
        nodeId: created.node.id,
        spaceId: input.spaceId,
        title: renderedTitle,
      },
      inverse: { kind: "node.delete", nodeId: created.node.id },
    });

    return { node: created.node };
  },
});
