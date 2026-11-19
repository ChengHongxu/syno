import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

// ---- 公共 schema ----

const PluginKind = z.enum(["field_type", "view", "template", "mcp_tools"]);

const PluginView = z.object({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  slug: z.string(),
  version: z.string(),
  manifest: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  installedBy: z.string(),
  createdAt: z.string(),
});

// ---- Ops ----

/** 安装插件（声明式扩展：字段类型/视图/模板/MCP 工具包）。 */
export const pluginInstall = defineOp({
  name: "plugin.install",
  title: "安装插件",
  description: "在工作空间安装一个声明式扩展插件（字段类型、视图、模板或外部 MCP 工具包）。只有工作空间 owner 可操作。",
  input: z.object({
    kind: PluginKind,
    name: z.string().min(1).max(120),
    slug: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/, "slug 只允许小写字母、数字和 -"),
    version: z.string().max(40).default("0.0.1"),
    manifest: z.record(z.string(), z.unknown()).default({}),
  }),
  output: z.object({ plugin: PluginView }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const id = ulid();
    const r = await c.query<{
      id: string; kind: string; name: string; slug: string; version: string;
      manifest: Record<string, unknown>; enabled: boolean; installed_by: string; created_at: Date;
    }>(
      `insert into plugins (id, workspace_id, kind, name, slug, version, manifest, installed_by)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       on conflict (workspace_id, slug) do update
         set name = $4, version = $6, manifest = $7::jsonb, enabled = true, updated_at = now()
       returning id, kind, name, slug, version, manifest, enabled, installed_by, created_at`,
      [id, ctx.principal.workspace_id, input.kind, input.name, input.slug, input.version,
        JSON.stringify(input.manifest), ctx.principal.id],
    );
    const p = r.rows[0]!;
    await recordChange(c, ctx, {
      op: "plugin.install",
      riskClass: 2,
      nodeId: null,
      payload: { pluginId: p.id, slug: input.slug, kind: input.kind },
      inverse: { kind: "plugin.uninstall", pluginId: p.id },
    });
    return {
      plugin: {
        id: p.id, kind: p.kind, name: p.name, slug: p.slug, version: p.version,
        manifest: p.manifest, enabled: p.enabled, installedBy: p.installed_by,
        createdAt: p.created_at.toISOString(),
      },
    };
  },
});

/** 列出工作空间已安装的插件。 */
export const pluginList = defineOp({
  name: "plugin.list",
  title: "列出插件",
  description: "返回工作空间已安装的所有插件，可按 kind 过滤。",
  input: z.object({ kind: PluginKind.optional() }),
  output: z.object({ plugins: z.array(PluginView) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    const rows = await c.query<{
      id: string; kind: string; name: string; slug: string; version: string;
      manifest: Record<string, unknown>; enabled: boolean; installed_by: string; created_at: Date;
    }>(
      `select id, kind, name, slug, version, manifest, enabled, installed_by, created_at
       from plugins where workspace_id = $1 ${input.kind ? "and kind = $2" : ""}
       order by created_at desc`,
      input.kind ? [ctx.principal.workspace_id, input.kind] : [ctx.principal.workspace_id],
    );
    return {
      plugins: rows.rows.map((p) => ({
        id: p.id, kind: p.kind, name: p.name, slug: p.slug, version: p.version,
        manifest: p.manifest, enabled: p.enabled, installedBy: p.installed_by,
        createdAt: p.created_at.toISOString(),
      })),
    };
  },
});

/** 卸载（禁用）插件。 */
export const pluginUninstall = defineOp({
  name: "plugin.uninstall",
  title: "卸载插件",
  description: "禁用工作空间内的指定插件。只有工作空间 owner 可操作。",
  input: z.object({ pluginId: z.string() }),
  output: z.object({ ok: z.boolean() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const r = await c.query(
      `update plugins set enabled = false, updated_at = now()
       where id = $1 and workspace_id = $2`,
      [input.pluginId, ctx.principal.workspace_id],
    );
    if (r.rowCount === 0) throw new AppError("not_found", "插件不存在");
    await recordChange(c, ctx, {
      op: "plugin.uninstall",
      riskClass: 2,
      nodeId: null,
      payload: { pluginId: input.pluginId },
      inverse: { kind: "plugin.install", pluginId: input.pluginId },
    });
    return { ok: true };
  },
});

/** 注册或更新外部 MCP 工具端点。 */
export const mcpEndpointUpsert = defineOp({
  name: "mcp.endpointUpsert",
  title: "注册外部 MCP 端点",
  description: "为工作空间注册或更新一个外部 MCP 工具端点（HTTP 或 stdio proxy）。只有工作空间 owner 可操作。",
  input: z.object({
    endpointId: z.string().optional(),
    name: z.string().min(1).max(120),
    endpointUrl: z.string().url(),
    transport: z.enum(["http", "stdio_proxy"]).default("http"),
    authScheme: z.enum(["bearer", "oauth", "none"]).default("bearer"),
    tokenRef: z.string().max(500).optional().describe("bearer token（由应用层加密后存库）"),
    oauthClientId: z.string().max(200).optional(),
  }),
  output: z.object({ endpointId: z.string() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const id = input.endpointId ?? ulid();
    if (input.endpointId) {
      await c.query(
        `update external_mcp_endpoints
         set name = $3, endpoint_url = $4, transport = $5, auth_scheme = $6,
             token_ref = coalesce($7, token_ref), oauth_client_id = $8,
             enabled = true, updated_at = now()
         where id = $1 and workspace_id = $2`,
        [id, ctx.principal.workspace_id, input.name, input.endpointUrl,
          input.transport, input.authScheme, input.tokenRef ?? null, input.oauthClientId ?? null],
      );
    } else {
      await c.query(
        `insert into external_mcp_endpoints
           (id, workspace_id, name, endpoint_url, transport, auth_scheme, token_ref, oauth_client_id, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, ctx.principal.workspace_id, input.name, input.endpointUrl,
          input.transport, input.authScheme, input.tokenRef ?? null, input.oauthClientId ?? null,
          ctx.principal.id],
      );
    }
    await recordChange(c, ctx, {
      op: "mcp.endpointUpsert",
      riskClass: 2,
      nodeId: null,
      payload: { endpointId: id, name: input.name, endpointUrl: input.endpointUrl },
      inverse: { kind: "mcp.endpointDelete", endpointId: id },
    });
    return { endpointId: id };
  },
});

/** 列出工作空间已注册的外部 MCP 端点。 */
export const mcpEndpointList = defineOp({
  name: "mcp.endpointList",
  title: "列出外部 MCP 端点",
  description: "返回工作空间已注册的所有外部 MCP 工具端点（不含 token 明文）。",
  input: z.object({}),
  output: z.object({
    endpoints: z.array(z.object({
      id: z.string(),
      name: z.string(),
      endpointUrl: z.string(),
      transport: z.string(),
      authScheme: z.string(),
      enabled: z.boolean(),
      lastSeenAt: z.string().nullable(),
      lastError: z.string().nullable(),
      createdAt: z.string(),
    })),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(_input, ctx, c) {
    const rows = await c.query<{
      id: string; name: string; endpoint_url: string; transport: string; auth_scheme: string;
      enabled: boolean; last_seen_at: Date | null; last_error: string | null; created_at: Date;
    }>(
      `select id, name, endpoint_url, transport, auth_scheme, enabled, last_seen_at, last_error, created_at
       from external_mcp_endpoints where workspace_id = $1 order by created_at desc`,
      [ctx.principal.workspace_id],
    );
    return {
      endpoints: rows.rows.map((r) => ({
        id: r.id, name: r.name, endpointUrl: r.endpoint_url, transport: r.transport,
        authScheme: r.auth_scheme, enabled: r.enabled,
        lastSeenAt: r.last_seen_at?.toISOString() ?? null,
        lastError: r.last_error ?? null,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});
