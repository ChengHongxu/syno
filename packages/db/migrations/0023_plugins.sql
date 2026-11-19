-- 0023: M6-5 插件 — 声明式扩展（字段类型、视图、模板）+ 外部 MCP 工具包注册

-- 已安装插件清单。manifest 存完整声明（字段类型/视图/模板/MCP 工具）。
create table if not exists plugins (
  id            text primary key,                 -- ULID
  workspace_id  text not null references workspaces(id) on delete cascade,
  kind          text not null check (kind in ('field_type','view','template','mcp_tools')),
  name          text not null,
  slug          text not null,                    -- 唯一标识（插件包名）
  version       text not null default '0.0.1',
  manifest       jsonb not null default '{}'::jsonb,
  -- field_type: { render: 'text'|'badge'|'chip', zod: 'z.string()', schemaKey: 'custom_x' }
  -- view: { component: 'kanban'|'calendar'|'custom', requiredFieldTypes: [...] }
  -- template: { bodyMarkdown, fields }
  -- mcp_tools: { endpoint, authScheme, tools: [...] }
  enabled       boolean not null default true,
  installed_by  text not null references principals(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (workspace_id, slug)
);

create index if not exists idx_plugins_ws_kind
  on plugins (workspace_id, kind, enabled);

-- 外部 MCP 工具包的凭据缓存（与本地 OAuth clients 分开：这些是本工作空间「调用」的远端工具）
create table if not exists external_mcp_endpoints (
  id              text primary key,
  workspace_id    text not null references workspaces(id) on delete cascade,
  name            text not null,
  endpoint_url    text not null,                  -- https://…/mcp
  transport       text not null default 'http' check (transport in ('http','stdio_proxy')),
  auth_scheme     text not null default 'bearer', -- 'bearer' | 'oauth' | 'none'
  -- bearer：存密钥的引用而非明文；明文由应用层加密
  token_ref       text,
  oauth_client_id text,                           -- 引用 oauth_clients
  enabled         boolean not null default true,
  last_seen_at    timestamptz,
  last_error      text,
  created_by      text not null references principals(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists idx_ext_mcp_ws
  on external_mcp_endpoints (workspace_id, enabled);
