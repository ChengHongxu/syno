import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import type { PoolClient } from "pg";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

// ---- 类型 ----

export interface OrganizationRow {
  id: string;
  slug: string;
  name: string;
  owner_id: string;
  created_at: Date;
}

export interface OrgMemberRow {
  id: string;
  organization_id: string;
  principal_id: string;
  role: string;
  invited_by: string | null;
  joined_at: Date;
  display_name: string;
  handle: string;
}

export interface SsoConnectionRow {
  id: string;
  organization_id: string;
  kind: string;
  name: string;
  issuer_url: string | null;
  client_id: string | null;
  metadata_url: string | null;
  domains: string[];
  enabled: boolean;
  created_at: Date;
}

function toOrgView(r: OrganizationRow) {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    ownerId: r.owner_id,
    createdAt: r.created_at.toISOString(),
  };
}

// ---- Ops ----

/** 创建组织。任何人类主体都可创建，创建者自动成为 owner。 */
export const orgCreate = defineOp({
  name: "org.create",
  title: "创建组织",
  description: "创建一个组织实体，用于跨多个工作空间统一成员与 SSO。创建者自动成为组织 owner。",
  input: z.object({
    slug: z.string().min(2).max(60).regex(/^[a-z0-9-]+$/, "slug 只允许小写字母、数字和 -"),
    name: z.string().min(1).max(120),
  }),
  output: z.object({ organization: z.custom<ReturnType<typeof toOrgView>>() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind !== "human") {
      throw new AppError("forbidden", "只有人类可以创建组织");
    }
    const existing = await c.query<{ id: string }>(
      "select id from organizations where slug = $1",
      [input.slug],
    );
    if (existing.rows[0]) throw new AppError("conflict", `组织 slug ${input.slug} 已被使用`);
    const id = ulid();
    const r = await c.query<OrganizationRow>(
      `insert into organizations (id, slug, name, owner_id)
       values ($1, $2, $3, $4) returning *`,
      [id, input.slug, input.name, ctx.principal.id],
    );
    // 创建者加入为 owner 成员
    await c.query(
      `insert into organization_members (id, organization_id, principal_id, role, invited_by)
       values ($1, $2, $3, 'owner', $4)`,
      [ulid(), id, ctx.principal.id, ctx.principal.id],
    );
    await recordChange(c, ctx, {
      op: "org.create",
      riskClass: 2,
      nodeId: null,
      payload: { organizationId: id, slug: input.slug, name: input.name },
      inverse: { kind: "org.delete", organizationId: id },
    });
    return { organization: toOrgView(r.rows[0]!) };
  },
});

/** 列出当前主体所在的组织及其成员。 */
export const orgList = defineOp({
  name: "org.list",
  title: "列出组织",
  description: "返回当前主体加入的组织列表，以及每个组织的成员。",
  input: z.object({}),
  output: z.object({
    organizations: z.array(z.object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      role: z.string(),
      members: z.array(z.object({
        principalId: z.string(),
        displayName: z.string(),
        handle: z.string(),
        role: z.string(),
      })),
    })),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(_input, ctx, c) {
    const orgs = await c.query<{ id: string; slug: string; name: string; role: string }>(
      `select o.id, o.slug, o.name, om.role
       from organizations o
       join organization_members om on om.organization_id = o.id
       where om.principal_id = $1`,
      [ctx.principal.id],
    );
    if (orgs.rows.length === 0) return { organizations: [] };
    const members = await c.query<{ organization_id: string; principal_id: string; display_name: string; handle: string; role: string }>(
      `select om.organization_id, om.principal_id, p.display_name, p.handle, om.role
       from organization_members om
       join principals p on p.id = om.principal_id
       where om.organization_id = any($1::text[])`,
      [orgs.rows.map((o) => o.id)],
    );
    const memberByOrg = new Map<string, Array<{ principalId: string; displayName: string; handle: string; role: string }>>();
    for (const m of members.rows) {
      const arr = memberByOrg.get(m.organization_id) ?? [];
      arr.push({ principalId: m.principal_id, displayName: m.display_name, handle: m.handle, role: m.role });
      memberByOrg.set(m.organization_id, arr);
    }
    return {
      organizations: orgs.rows.map((o) => ({
        id: o.id,
        slug: o.slug,
        name: o.name,
        role: o.role,
        members: memberByOrg.get(o.id) ?? [],
      })),
    };
  },
});

/** 邀请成员加入组织（需组织 admin 或 owner）。 */
export const orgInviteMember = defineOp({
  name: "org.inviteMember",
  title: "邀请组织成员",
  description: "将一个已有主体加入组织，指定角色（owner/admin/member）。只有组织 admin 或 owner 可操作。",
  input: z.object({
    organizationId: z.string(),
    principalId: z.string(),
    role: z.enum(["admin", "member"]).default("member"),
  }),
  output: z.object({ ok: z.boolean() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    // 校验操作者权限
    const inviter = await c.query<{ role: string }>(
      `select role from organization_members where organization_id = $1 and principal_id = $2`,
      [input.organizationId, ctx.principal.id],
    );
    const invRole = inviter.rows[0]?.role;
    if (!invRole || (invRole !== "owner" && invRole !== "admin")) {
      throw new AppError("forbidden", "只有组织 admin 或 owner 可以邀请成员");
    }
    const member = await c.query(
      `insert into organization_members (id, organization_id, principal_id, role, invited_by)
       values ($1, $2, $3, $4, $5)
       on conflict (organization_id, principal_id) do update set role = $4`,
      [ulid(), input.organizationId, input.principalId, input.role, ctx.principal.id],
    );
    await recordChange(c, ctx, {
      op: "org.inviteMember",
      riskClass: 2,
      nodeId: null,
      payload: { organizationId: input.organizationId, principalId: input.principalId, role: input.role },
      inverse: { kind: "org.removeMember", organizationId: input.organizationId, principalId: input.principalId },
    });
    return { ok: member.rowCount! > 0 };
  },
});

/** 注册一个 SSO 连接（SAML 或 OIDC）。只有组织 owner 可操作。 */
export const ssoUpsertConnection = defineOp({
  name: "sso.upsertConnection",
  title: "注册 SSO 连接",
  description: "为组织新增或更新一个 SSO 连接（SAML 元数据或 OIDC issuer）。只有组织 owner 可操作。",
  input: z.object({
    organizationId: z.string(),
    connectionId: z.string().optional(),
    kind: z.enum(["saml", "oidc"]),
    name: z.string().min(1).max(80),
    issuerUrl: z.string().url().optional().describe("OIDC issuer URL"),
    clientId: z.string().max(200).optional(),
    clientSecret: z.string().max(500).optional().describe("OIDC client secret；由应用层加密后存库"),
    metadataUrl: z.string().url().optional().describe("SAML metadata URL"),
    metadataXml: z.string().optional().describe("SAML metadata XML（inline）"),
    domains: z.array(z.string().min(1).max(100)).default([]).describe("允许的邮箱域"),
  }),
  output: z.object({ connectionId: z.string() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    // 校验组织 owner
    const m = await c.query<{ role: string }>(
      `select role from organization_members where organization_id = $1 and principal_id = $2`,
      [input.organizationId, ctx.principal.id],
    );
    if (m.rows[0]?.role !== "owner") {
      throw new AppError("forbidden", "只有组织 owner 可以配置 SSO");
    }
    const id = input.connectionId ?? ulid();
    if (input.connectionId) {
      await c.query(
        `update sso_connections set
           kind = $3, name = $4, issuer_url = $5, client_id = $6, client_secret = coalesce($7, client_secret),
           metadata_url = $8, metadata_xml = coalesce($9, metadata_xml), domains = $10,
           enabled = true, updated_at = now()
         where id = $1 and organization_id = $2`,
        [
          id, input.organizationId, input.kind, input.name,
          input.issuerUrl ?? null, input.clientId ?? null, input.clientSecret ?? null,
          input.metadataUrl ?? null, input.metadataXml ?? null, input.domains,
        ],
      );
    } else {
      await c.query(
        `insert into sso_connections
           (id, organization_id, kind, name, issuer_url, client_id, client_secret,
            metadata_url, metadata_xml, domains, enabled, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11)`,
        [
          id, input.organizationId, input.kind, input.name,
          input.issuerUrl ?? null, input.clientId ?? null, input.clientSecret ?? null,
          input.metadataUrl ?? null, input.metadataXml ?? null, input.domains,
          ctx.principal.id,
        ],
      );
    }
    await recordChange(c, ctx, {
      op: "sso.upsertConnection",
      riskClass: 2,
      nodeId: null,
      payload: { connectionId: id, organizationId: input.organizationId, kind: input.kind, name: input.name },
      inverse: { kind: "sso.deleteConnection", connectionId: id },
    });
    return { connectionId: id };
  },
});

/** 列出组织的 SSO 连接。 */
export const ssoListConnections = defineOp({
  name: "sso.listConnections",
  title: "列出 SSO 连接",
  description: "返回组织已配置的 SSO 连接（不含 client secret）。只有组织成员可调用。",
  input: z.object({ organizationId: z.string() }),
  output: z.object({
    connections: z.array(z.object({
      id: z.string(),
      kind: z.string(),
      name: z.string(),
      issuerUrl: z.string().nullable(),
      clientId: z.string().nullable(),
      metadataUrl: z.string().nullable(),
      domains: z.array(z.string()),
      enabled: z.boolean(),
      createdAt: z.string(),
    })),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    // 校验成员
    const m = await c.query<{ role: string }>(
      `select role from organization_members where organization_id = $1 and principal_id = $2`,
      [input.organizationId, ctx.principal.id],
    );
    if (!m.rows[0]) throw new AppError("forbidden", "只有组织成员可以查看 SSO 配置");
    const rows = await c.query<SsoConnectionRow & { created_at: Date }>(
      `select id, organization_id, kind, name, issuer_url, client_id, metadata_url, domains, enabled, created_at
       from sso_connections where organization_id = $1 order by created_at desc`,
      [input.organizationId],
    );
    return {
      connections: rows.rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        issuerUrl: r.issuer_url,
        clientId: r.client_id,
        metadataUrl: r.metadata_url,
        domains: r.domains,
        enabled: r.enabled,
        createdAt: (r as unknown as { created_at: Date }).created_at.toISOString(),
      })),
    };
  },
});
