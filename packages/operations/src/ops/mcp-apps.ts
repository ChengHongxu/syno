/**
 * Phase 3 Layer 3 人机同源协议扩展：MCP Apps（SEP-1865 `io.modelcontextprotocol/ui`）
 * 沙箱 iframe 扩展注册表、CSP 策略生成、UI 资源拉取与受控 Op 代理调用。
 *
 * 安全基线：
 * 1. `uiResourceUri` 必须以 `ui://` 开头；
 * 2. `serverUrl` 仅允许 `builtin://` 内置安全微件，或通过 SSRF 校验的公网 `http(s)://` 地址；
 * 3. `mcpApp.fetchUi` 强制注入严格 CSP（白名单外禁止外联与资源加载），远端拉取限 128KB + 5s 超时 + 禁跳转；
 * 4. `mcpApp.invokeOp` 严格校验 `enabled`、`allowed_ops` 白名单、写操作 `userConfirmed === true` 门禁，
 *    并通过 `ctx.runOp` 执行完整 Zanzibar ACL、风险评估与 hash 链审计。
 */
import type { PoolClient } from "pg";
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { defineOp, type RiskClass } from "../types.js";
import { recordChange } from "../audit.js";
import { nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import { assessOpRisk } from "../risk.js";
import { loadEffectiveTrustLevel, requiresProposal, resolveTargetSpaceId } from "../trust.js";
import { validateWebhookTargetUrl } from "../webhook-dispatch.js";

const MAX_UI_HTML_BYTES = 128 * 1024;
const SAFE_CSP_DOMAIN_RE =
  /^(?:https?:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?|[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d{1,5})?)$/;

export interface McpAppCspPolicy {
  connectDomains?: string[];
  resourceDomains?: string[];
}

export interface McpAppExtensionView {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  icon: string;
  serverUrl: string;
  uiResourceUri: string;
  cspPolicy: McpAppCspPolicy;
  allowedOps: string[];
  grantedPrincipalId: string | null;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface McpAppExtensionRow {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  icon: string;
  server_url: string;
  ui_resource_uri: string;
  csp_policy: McpAppCspPolicy | null;
  allowed_ops: unknown;
  granted_principal_id: string | null;
  enabled: boolean;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const CspPolicySchema = z.object({
  connectDomains: z.array(z.string().trim().min(1).max(255)).max(20).optional(),
  resourceDomains: z.array(z.string().trim().min(1).max(255)).max(20).optional(),
});

const McpAppViewSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  serverUrl: z.string(),
  uiResourceUri: z.string(),
  cspPolicy: CspPolicySchema,
  allowedOps: z.array(z.string()),
  grantedPrincipalId: z.string().nullable(),
  enabled: z.boolean(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function normalizeAllowedOps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function validateAndSanitizeCspPolicy(raw: McpAppCspPolicy | undefined): McpAppCspPolicy {
  if (!raw) return {};
  const checkList = (list: string[] | undefined, field: string): string[] | undefined => {
    if (!list) return undefined;
    const out: string[] = [];
    for (const rawDomain of list) {
      const d = rawDomain.trim();
      if (!SAFE_CSP_DOMAIN_RE.test(d)) {
        throw new AppError("bad_request", `CSP ${field} 包含非法域名格式: ${rawDomain}`);
      }
      if (!out.includes(d)) out.push(d);
    }
    return out;
  };
  const connectDomains = checkList(raw.connectDomains, "connectDomains");
  const resourceDomains = checkList(raw.resourceDomains, "resourceDomains");
  return {
    ...(connectDomains ? { connectDomains } : {}),
    ...(resourceDomains ? { resourceDomains } : {}),
  };
}

function validateUiResourceUri(uri: string): string {
  const clean = uri.trim();
  if (!clean.startsWith("ui://") || clean.length <= 5 || /[\s"'<>\\]/.test(clean)) {
    throw new AppError("bad_request", "uiResourceUri 必须是以 ui:// 开头的合法资源 URI");
  }
  return clean;
}

async function validateMcpAppServerUrl(
  serverUrl: string,
  opts?: { resolveDns?: boolean },
): Promise<string> {
  const clean = serverUrl.trim();
  if (clean.startsWith("builtin://")) {
    if (clean.length <= "builtin://".length || /[\s"'<>\\]/.test(clean)) {
      throw new AppError("bad_request", "无效的 builtin:// MCP App 地址");
    }
    return clean;
  }
  await validateWebhookTargetUrl(clean, false, opts);
  return clean;
}

/** 依据扩展声明的白名单生成严格 iframe Content-Security-Policy 头 */
export function buildMcpAppCsp(policy: McpAppCspPolicy | null | undefined): string {
  const safe = validateAndSanitizeCspPolicy(policy ?? {});
  const connectSrc =
    safe.connectDomains && safe.connectDomains.length > 0
      ? safe.connectDomains.join(" ")
      : "'none'";
  const resourceExtra =
    safe.resourceDomains && safe.resourceDomains.length > 0
      ? ` ${safe.resourceDomains.join(" ")}`
      : "";
  return [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data:${resourceExtra}`,
    `font-src 'self' data:${resourceExtra}`,
    `connect-src ${connectSrc}`,
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join("; ");
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toAppView(r: McpAppExtensionRow): McpAppExtensionView {
  const rawCsp =
    r.csp_policy && typeof r.csp_policy === "object" && !Array.isArray(r.csp_policy)
      ? r.csp_policy
      : {};
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    name: r.name,
    description: r.description,
    icon: r.icon,
    serverUrl: r.server_url,
    uiResourceUri: r.ui_resource_uri,
    cspPolicy: {
      ...(Array.isArray(rawCsp.connectDomains) ? { connectDomains: rawCsp.connectDomains } : {}),
      ...(Array.isArray(rawCsp.resourceDomains) ? { resourceDomains: rawCsp.resourceDomains } : {}),
    },
    allowedOps: normalizeAllowedOps(r.allowed_ops),
    grantedPrincipalId: r.granted_principal_id,
    enabled: r.enabled,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

async function readBoundedResponseUtf8(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AppError("bad_request", `MCP App UI 响应体超过 ${maxBytes} 字节上限`);
  }
  const body = response.body;
  if (!body) {
    const txt = await response.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) {
      throw new AppError("bad_request", `MCP App UI 响应体超过 ${maxBytes} 字节上限`);
    }
    return txt;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AppError("bad_request", `MCP App UI 响应体超过 ${maxBytes} 字节上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function renderBuiltinWidgetHtml(
  c: PoolClient,
  workspaceId: string,
  principalId: string,
  app: McpAppExtensionView,
): Promise<string> {
  const subject = subjectOf(principalId);
  const statsRes = await c.query<{
    total: number;
    verified: number;
    reviewed: number;
    draft: number;
    stale: number;
  }>(
    `select count(*)::int as total,
            count(*) filter (where n.review_state = 'verified')::int as verified,
            count(*) filter (where n.review_state = 'reviewed')::int as reviewed,
            count(*) filter (where n.review_state = 'draft')::int as draft,
            count(*) filter (where n.review_state = 'stale')::int as stale
       from nodes n
      where n.workspace_id = $1
        and n.deleted_at is null
        and ${nodeViewerAclExistsSql("$2", "n")}`,
    [workspaceId, subject],
  );
  const stats = statsRes.rows[0] ?? { total: 0, verified: 0, reviewed: 0, draft: 0, stale: 0 };

  const propRes = await c.query<{ open_count: number }>(
    `select count(*)::int as open_count
       from proposals
      where workspace_id = $1 and status = 'open'`,
    [workspaceId],
  );
  const openProposals = propRes.rows[0]?.open_count ?? 0;

  const uri = app.uiResourceUri.toLowerCase();
  const widgetTitle = escapeHtml(app.name);
  const widgetDesc = escapeHtml(app.description || `SEP-1865 沙箱微件 · ${app.uiResourceUri}`);
  const allowedOpsHtml = app.allowedOps
    .map((op) => `<span class="chip">${escapeHtml(op)}</span>`)
    .join("");

  let bodyCards = "";
  if (uri.includes("trust")) {
    bodyCards = `
      <div class="grid">
        <div class="card"><div class="label">已验证 Verified</div><div class="value ok">${stats.verified}</div></div>
        <div class="card"><div class="label">已审阅 Reviewed</div><div class="value">${stats.reviewed}</div></div>
        <div class="card"><div class="label">草稿 Draft</div><div class="value">${stats.draft}</div></div>
        <div class="card"><div class="label">过期 Stale</div><div class="value warn">${stats.stale}</div></div>
      </div>`;
  } else if (uri.includes("kanban")) {
    bodyCards = `
      <div class="grid">
        <div class="card"><div class="label">待审阅</div><div class="value">${stats.draft}</div></div>
        <div class="card"><div class="label">已审阅</div><div class="value">${stats.reviewed}</div></div>
        <div class="card"><div class="label">权威 Verified</div><div class="value ok">${stats.verified}</div></div>
        <div class="card"><div class="label">待批提案</div><div class="value warn">${openProposals}</div></div>
      </div>`;
  } else {
    bodyCards = `
      <div class="grid">
        <div class="card"><div class="label">可见节点总数</div><div class="value">${stats.total}</div></div>
        <div class="card"><div class="label">已验证权威</div><div class="value ok">${stats.verified}</div></div>
        <div class="card"><div class="label">待复核过期</div><div class="value warn">${stats.stale}</div></div>
        <div class="card"><div class="label">待审批提案</div><div class="value">${openProposals}</div></div>
      </div>`;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${widgetTitle}</title>
<style>
  :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; padding: 16px; background: #faf9f6; color: #1c1917; }
  h1 { margin: 0 0 4px; font-size: 16px; font-weight: 600; }
  p { margin: 0 0 12px; font-size: 12px; color: #57534e; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; }
  .card { background: #ffffff; border: 1px solid #e7e5e4; border-radius: 10px; padding: 12px; }
  .label { font-size: 11px; color: #78716c; margin-bottom: 6px; }
  .value { font-size: 22px; font-weight: 700; }
  .value.ok { color: #15803d; }
  .value.warn { color: #b45309; }
  .ops { margin-top: 12px; display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #f5f5f4; border: 1px solid #d6d3d1; }
</style>
</head>
<body>
  <h1>${widgetTitle}</h1>
  <p>${widgetDesc}</p>
  ${bodyCards}
  ${allowedOpsHtml ? `<div class="ops">${allowedOpsHtml}</div>` : ""}
  <script>
    window.synoInvokeOp = function (op, input, userConfirmed) {
      window.parent.postMessage({
        jsonrpc: "2.0",
        method: "ui/callOp",
        params: { appId: ${JSON.stringify(app.id)}, op: op, input: input || {}, userConfirmed: Boolean(userConfirmed) }
      }, "*");
    };
  </script>
</body>
</html>`;
}

export const mcpAppList = defineOp({
  name: "mcpApp.list",
  title: "列出已注册的 MCP Apps 扩展",
  description: "列出当前工作空间已注册的 MCP Apps（SEP-1865 io.modelcontextprotocol/ui）沙箱扩展。",
  input: z.object({
    enabledOnly: z.boolean().optional(),
  }),
  output: z.object({
    apps: z.array(McpAppViewSchema),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const res = await c.query<McpAppExtensionRow>(
      `select * from mcp_app_extensions
        where workspace_id = $1
          and ($2::boolean is not true or enabled = true)
        order by updated_at desc`,
      [wsId, Boolean(input.enabledOnly)],
    );
    return { apps: res.rows.map(toAppView) };
  },
});

export const mcpAppRegister = defineOp({
  name: "mcpApp.register",
  title: "注册 MCP App 扩展",
  description:
    "在当前工作空间注册一个 MCP Apps（SEP-1865）沙箱微件扩展，校验 ui:// 资源地址、SSRF 安全边界、CSP 白名单与允许调用的操作列表。",
  input: z.object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    icon: z.string().trim().min(1).max(40).default("puzzle"),
    serverUrl: z.string().trim().min(1).max(1000),
    uiResourceUri: z.string().trim().min(1).max(500),
    cspPolicy: CspPolicySchema.default({}),
    allowedOps: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
    grantedPrincipalId: z.string().min(1).nullable().optional(),
    enabled: z.boolean().default(true),
  }),
  output: z.object({
    app: McpAppViewSchema,
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const uiUri = validateUiResourceUri(input.uiResourceUri);
    const serverUrl = await validateMcpAppServerUrl(input.serverUrl);
    const cspPolicy = validateAndSanitizeCspPolicy(input.cspPolicy);
    const allowedOps = normalizeAllowedOps(input.allowedOps);

    if (input.grantedPrincipalId) {
      const pRes = await c.query<{ id: string }>(
        "select id from principals where id = $1 and workspace_id = $2",
        [input.grantedPrincipalId, wsId],
      );
      if (!pRes.rows[0]) throw new AppError("not_found", "授权主体不存在");
    }

    const id = ulid();
    const res = await c.query<McpAppExtensionRow>(
      `insert into mcp_app_extensions
        (id, workspace_id, name, description, icon, server_url, ui_resource_uri, csp_policy, allowed_ops, granted_principal_id, enabled, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12)
       returning *`,
      [
        id,
        wsId,
        input.name,
        input.description,
        input.icon,
        serverUrl,
        uiUri,
        JSON.stringify(cspPolicy),
        JSON.stringify(allowedOps),
        input.grantedPrincipalId ?? null,
        input.enabled,
        ctx.principal.id,
      ],
    );

    await recordChange(c, ctx, {
      op: "mcpApp.register",
      riskClass: 2,
      nodeId: null,
      payload: {
        appId: id,
        name: input.name,
        serverUrl,
        uiResourceUri: uiUri,
        allowedOps,
        enabled: input.enabled,
      },
      inverse: null,
    });

    return { app: toAppView(res.rows[0]!) };
  },
});

export const mcpAppUpdate = defineOp({
  name: "mcpApp.update",
  title: "更新 MCP App 扩展",
  description: "修改已注册 MCP App 扩展的名称、地址、CSP 白名单、允许调用的操作列表或启停状态。",
  input: z.object({
    appId: z.string().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).optional(),
    icon: z.string().trim().min(1).max(40).optional(),
    serverUrl: z.string().trim().min(1).max(1000).optional(),
    uiResourceUri: z.string().trim().min(1).max(500).optional(),
    cspPolicy: CspPolicySchema.optional(),
    allowedOps: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    grantedPrincipalId: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
  }),
  output: z.object({
    app: McpAppViewSchema,
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<McpAppExtensionRow>(
      "select * from mcp_app_extensions where id = $1 and workspace_id = $2",
      [input.appId, wsId],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "MCP App 扩展不存在");

    const nextServerUrl =
      input.serverUrl !== undefined
        ? await validateMcpAppServerUrl(input.serverUrl)
        : cur.server_url;
    const nextUiUri =
      input.uiResourceUri !== undefined
        ? validateUiResourceUri(input.uiResourceUri)
        : cur.ui_resource_uri;
    const nextCsp =
      input.cspPolicy !== undefined
        ? validateAndSanitizeCspPolicy(input.cspPolicy)
        : (cur.csp_policy ?? {});
    const nextAllowedOps =
      input.allowedOps !== undefined
        ? normalizeAllowedOps(input.allowedOps)
        : normalizeAllowedOps(cur.allowed_ops);
    const nextGrantedPrincipal =
      input.grantedPrincipalId !== undefined
        ? input.grantedPrincipalId
        : cur.granted_principal_id;

    if (nextGrantedPrincipal) {
      const pRes = await c.query<{ id: string }>(
        "select id from principals where id = $1 and workspace_id = $2",
        [nextGrantedPrincipal, wsId],
      );
      if (!pRes.rows[0]) throw new AppError("not_found", "授权主体不存在");
    }

    const updated = await c.query<McpAppExtensionRow>(
      `update mcp_app_extensions
          set name = $3,
              description = $4,
              icon = $5,
              server_url = $6,
              ui_resource_uri = $7,
              csp_policy = $8::jsonb,
              allowed_ops = $9::jsonb,
              granted_principal_id = $10,
              enabled = $11,
              updated_at = now()
        where id = $1 and workspace_id = $2
        returning *`,
      [
        cur.id,
        wsId,
        input.name ?? cur.name,
        input.description ?? cur.description,
        input.icon ?? cur.icon,
        nextServerUrl,
        nextUiUri,
        JSON.stringify(nextCsp),
        JSON.stringify(nextAllowedOps),
        nextGrantedPrincipal,
        input.enabled ?? cur.enabled,
      ],
    );

    await recordChange(c, ctx, {
      op: "mcpApp.update",
      riskClass: 2,
      nodeId: null,
      payload: {
        appId: cur.id,
        name: input.name ?? cur.name,
        enabled: input.enabled ?? cur.enabled,
        allowedOps: nextAllowedOps,
      },
      inverse: null,
    });

    return { app: toAppView(updated.rows[0]!) };
  },
});

export const mcpAppDelete = defineOp({
  name: "mcpApp.delete",
  title: "删除 MCP App 扩展",
  description: "从工作空间移除已注册的 MCP App 扩展。",
  input: z.object({
    appId: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const delRes = await c.query<{ id: string; name: string }>(
      "delete from mcp_app_extensions where id = $1 and workspace_id = $2 returning id, name",
      [input.appId, wsId],
    );
    if (!delRes.rows[0]) throw new AppError("not_found", "MCP App 扩展不存在");

    await recordChange(c, ctx, {
      op: "mcpApp.delete",
      riskClass: 2,
      nodeId: null,
      payload: { appId: input.appId, name: delRes.rows[0].name },
      inverse: null,
    });

    return { deleted: true };
  },
});

export const mcpAppFetchUi = defineOp({
  name: "mcpApp.fetchUi",
  title: "获取 MCP App 沙箱 UI 内容",
  description:
    "拉取已启用 MCP App 的沙箱 HTML（builtin:// 渲染内置安全微件；远端服务经 SSRF 守卫 + 128KB 上限 + 5s 超时通过 JSON-RPC resources/read 拉取），并返回严格 CSP 策略头。",
  input: z.object({
    appId: z.string().min(1),
    params: z.record(z.string(), z.unknown()).default({}),
  }),
  output: z.object({
    app: McpAppViewSchema,
    html: z.string(),
    cspHeader: z.string(),
    allowedOps: z.array(z.string()),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const res = await c.query<McpAppExtensionRow>(
      "select * from mcp_app_extensions where id = $1 and workspace_id = $2",
      [input.appId, wsId],
    );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "MCP App 扩展不存在");
    if (!row.enabled) throw new AppError("forbidden", "该 MCP App 扩展已停用");

    const app = toAppView(row);
    const cspHeader = buildMcpAppCsp(app.cspPolicy);

    if (app.serverUrl.startsWith("builtin://")) {
      const html = await renderBuiltinWidgetHtml(c, wsId, ctx.principal.id, app);
      return {
        app,
        html,
        cspHeader,
        allowedOps: app.allowedOps,
      };
    }

    // 远端 MCP App 的网络 I/O 推迟至 afterCommit，避免阻塞数据库事务连接
    return {
      app,
      html: "",
      cspHeader,
      allowedOps: app.allowedOps,
    };
  },
  async afterCommit(input, txResult) {
    const { app, cspHeader, allowedOps } = txResult;
    if (app.serverUrl.startsWith("builtin://")) {
      return txResult;
    }

    await validateMcpAppServerUrl(app.serverUrl, { resolveDns: true });

    const rpcBody = JSON.stringify({
      jsonrpc: "2.0",
      id: `syno-ui-${ulid()}`,
      method: "resources/read",
      params: {
        uri: app.uiResourceUri,
        arguments: input.params ?? {},
      },
    });

    const response = await fetch(app.serverUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        accept: "application/json",
        "user-agent": "Syno-MCP-Apps/0.1",
      },
      body: rpcBody,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });

    if (response.status < 200 || response.status >= 300) {
      throw new AppError("bad_request", `远端 MCP App 返回 HTTP ${response.status}`);
    }

    const rawText = await readBoundedResponseUtf8(response, MAX_UI_HTML_BYTES);
    let parsed: {
      error?: { message?: string };
      result?: {
        html?: unknown;
        contents?: Array<{ text?: unknown; mimeType?: unknown }>;
      };
    };
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new AppError("bad_request", "远端 MCP App 返回了无效的 JSON-RPC 响应");
    }

    if (parsed.error) {
      throw new AppError(
        "bad_request",
        `远端 MCP App resources/read 失败: ${parsed.error.message ?? "未知错误"}`,
      );
    }

    let html = "";
    const firstContent = parsed.result?.contents?.[0];
    if (firstContent && typeof firstContent.text === "string") {
      html = firstContent.text;
    } else if (typeof parsed.result?.html === "string") {
      html = parsed.result.html;
    } else {
      throw new AppError("bad_request", "远端 MCP App 未返回有效的 UI HTML 内容");
    }

    if (Buffer.byteLength(html, "utf8") > MAX_UI_HTML_BYTES) {
      throw new AppError("bad_request", `MCP App UI HTML 超过 ${MAX_UI_HTML_BYTES} 字节上限`);
    }

    return {
      app,
      html,
      cspHeader,
      allowedOps,
    };
  },
});

export const mcpAppInvokeOp = defineOp({
  name: "mcpApp.invokeOp",
  title: "代理执行 MCP App 声明的操作",
  description:
    "在严格校验扩展启用状态、allowed_ops 白名单与写操作人工确认门禁（userConfirmed: true）后，通过 OperationRegistry 完整权限/风险/审计通道执行目标操作。",
  input: z.object({
    appId: z.string().min(1),
    op: z.string().trim().min(1).max(100),
    input: z.record(z.string(), z.unknown()).default({}),
    userConfirmed: z.boolean().default(false),
  }),
  output: z.object({
    appId: z.string(),
    op: z.string(),
    result: z.unknown(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const res = await c.query<McpAppExtensionRow>(
      "select * from mcp_app_extensions where id = $1 and workspace_id = $2",
      [input.appId, wsId],
    );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "MCP App 扩展不存在");
    if (!row.enabled) throw new AppError("forbidden", "该 MCP App 扩展已停用");

    if (input.op.startsWith("mcpApp.")) {
      throw new AppError("forbidden", "MCP App 禁止嵌套调用 mcpApp.* 自身管理操作");
    }

    const allowedOps = normalizeAllowedOps(row.allowed_ops);
    if (!allowedOps.includes(input.op)) {
      throw new AppError(
        "forbidden",
        `MCP App「${row.name}」未获授权调用操作 ${input.op}`,
      );
    }

    if (!ctx.resolveOp || !ctx.runOp) {
      throw new AppError("internal", "缺少内部操作解析或执行器");
    }

    const targetOp = ctx.resolveOp(input.op);
    if (!targetOp) {
      throw new AppError("not_found", `未知操作: ${input.op}`);
    }

    if (targetOp.humanOnly && ctx.principal.kind !== "human") {
      throw new AppError("forbidden", `${targetOp.title}只能由人类操作`);
    }

    if (targetOp.baseRisk >= 1 && input.userConfirmed !== true) {
      throw new AppError(
        "forbidden",
        `写操作 ${targetOp.name} 必须经过用户显式确认（userConfirmed: true）`,
      );
    }

    // 若非人类主体调用写操作，额外复用信任阶梯检查，禁止绕过人工审批提案闸门
    if (ctx.principal.kind !== "human" && targetOp.baseRisk >= 1) {
      const parsedInner = targetOp.input.safeParse(input.input ?? {});
      if (!parsedInner.success) {
        throw new AppError("bad_request", "目标操作输入校验失败", parsedInner.error.issues);
      }
      const innerInput = parsedInner.data as never;
      const innerTarget = targetOp.target(innerInput, ctx);
      const innerAssessment = await assessOpRisk(c, targetOp, innerInput, ctx);
      const spaceId = await resolveTargetSpaceId(c, wsId, innerTarget, innerInput);
      const effTrust = await loadEffectiveTrustLevel(c, ctx.principal, spaceId, {
        enforceCircuitBreaker: true,
      });
      if (
        requiresProposal(
          { ...ctx.principal, trust_level: effTrust.trustLevel },
          innerAssessment.risk,
        )
      ) {
        throw new AppError("forbidden", `操作 ${targetOp.name} 需要人工审批提案，禁止通过 MCP App 直接执行`);
      }
    }

    const result = await ctx.runOp(targetOp.name, input.input ?? {}, ctx, c);
    const targetNodeId =
      typeof input.input["nodeId"] === "string" && input.input["nodeId"]
        ? input.input["nodeId"]
        : null;

    await recordChange(c, ctx, {
      op: "mcpApp.invokeOp",
      riskClass: Math.max(1, targetOp.baseRisk) as RiskClass,
      nodeId: targetNodeId,
      payload: {
        appId: row.id,
        appName: row.name,
        op: targetOp.name,
        userConfirmed: input.userConfirmed,
      },
      inverse: null,
    });

    return {
      appId: row.id,
      op: targetOp.name,
      result,
    };
  },
});
