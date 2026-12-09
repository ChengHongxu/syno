-- 0031: Phase 3 — Obsidian 级四层安全扩展生态
-- Layer 1 声明式零代码底座（自动化规则、工作区页面模板、自定义 Prompt/Skill 库）
-- Layer 2 视觉与交互微扩展（主题包、CSS 令牌覆写、用户自定义快捷键）
-- Layer 3 人机同源协议扩展（MCP Apps SEP-1865 沙箱 iframe 注册表）
-- 遵守 Expand-and-Contract 策略，全部表与 PG RLS 策略幂等可重复执行。

-- 1. 站内声明式自动化规则（Event / Schedule / Manual -> Filter DSL -> Action / Dispatch Agent）
create table if not exists automation_rules (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  space_id text references spaces(id) on delete cascade,
  name text not null,
  description text not null default '',
  enabled boolean not null default true,
  trigger_type text not null check (trigger_type in ('event', 'schedule', 'manual')),
  filter_dsl text not null default '',
  cron_expr text,
  action_type text not null
    check (action_type in ('set_prop', 'create_from_template', 'set_review_state', 'dispatch_agent', 'webhook')),
  action_config jsonb not null default '{}'::jsonb,
  last_run_at timestamptz,
  created_by text not null references principals(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists automation_rules_ws_enabled_idx
  on automation_rules (workspace_id, enabled, trigger_type);

create table if not exists automation_runs (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  rule_id text not null references automation_rules(id) on delete cascade,
  trigger_event_id text,
  status text not null check (status in ('success', 'failed', 'skipped')),
  summary text not null default '',
  error text,
  created_at timestamptz not null default now()
);

create index if not exists automation_runs_ws_rule_idx
  on automation_runs (workspace_id, rule_id, created_at desc);

-- 2. 工作区/空间页面模板（支持 {{date}} / {{time}} / {{author}} / {{space}} / {{title}} 变量插值）
create table if not exists workspace_templates (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  space_id text references spaces(id) on delete cascade,
  name text not null,
  description text not null default '',
  icon text not null default 'file-text',
  scope text not null default 'page' check (scope in ('page', 'subtree')),
  content_md text not null default '',
  default_props jsonb not null default '{}'::jsonb,
  variables jsonb not null default '[]'::jsonb,
  created_by text not null references principals(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists workspace_templates_ws_space_idx
  on workspace_templates (workspace_id, space_id, updated_at desc);

-- 3. 用户自定义 Prompt / Skill 库（人类 / 触发 = Agent MCP prompts/list 同步驱动）
create table if not exists custom_prompts (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  space_id text references spaces(id) on delete cascade,
  slug text not null,
  title text not null,
  description text not null default '',
  template text not null,
  arguments jsonb not null default '[]'::jsonb,
  default_agent_id text references principals(id) on delete set null,
  created_by text not null references principals(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, slug)
);

create index if not exists custom_prompts_ws_idx
  on custom_prompts (workspace_id, updated_at desc);

-- 4. MCP Apps（SEP-1865 io.modelcontextprotocol/ui）沙箱 iframe 扩展注册表
create table if not exists mcp_app_extensions (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  name text not null,
  description text not null default '',
  icon text not null default 'puzzle',
  server_url text not null,
  ui_resource_uri text not null,
  csp_policy jsonb not null default '{}'::jsonb,
  allowed_ops jsonb not null default '[]'::jsonb,
  granted_principal_id text references principals(id) on delete set null,
  enabled boolean not null default true,
  created_by text not null references principals(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists mcp_app_extensions_ws_enabled_idx
  on mcp_app_extensions (workspace_id, enabled, updated_at desc);

-- 5. 用户外观主题包、作用域 CSS 令牌覆写与自定义快捷键偏好
create table if not exists user_appearance_prefs (
  principal_id text primary key references principals(id) on delete cascade,
  workspace_id text not null references workspaces(id) on delete cascade,
  theme_preset text not null default 'paper-ink',
  custom_tokens jsonb not null default '{}'::jsonb,
  custom_keybindings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists user_appearance_prefs_ws_idx
  on user_appearance_prefs (workspace_id);

-- 6. PostgreSQL RLS 多租户工作空间隔离策略
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'automation_rules',
    'automation_runs',
    'workspace_templates',
    'custom_prompts',
    'mcp_app_extensions',
    'user_appearance_prefs'
  ] loop
    execute format('alter table %I enable row level security', tbl);
    if not exists (
      select 1 from pg_policies
       where schemaname = 'public'
         and tablename = tbl
         and policyname = tbl || '_workspace_isolation'
    ) then
      execute format(
        'create policy %I on %I using (coalesce(nullif(current_setting(''syno.workspace_id'', true), ''''), workspace_id) = workspace_id) with check (coalesce(nullif(current_setting(''syno.workspace_id'', true), ''''), workspace_id) = workspace_id)',
        tbl || '_workspace_isolation',
        tbl
      );
    end if;
  end loop;
end $$;
