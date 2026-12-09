-- 0030: Phase 2 — 人机同权 2.0、物化权限投影、PG RLS、空间级信任阶梯/熔断、A2A 任务、Critic 初审、语义分块与知识级联过期
-- 遵守 Expand-and-Contract 策略，全部新增表/列/索引/策略幂等可重复执行。

-- 1. 物化权限投影（对齐 OpenFGA / Zanzibar Leopard 反向索引）
create table if not exists principal_effective_access (
  workspace_id text not null references workspaces(id) on delete cascade,
  principal_id text not null references principals(id) on delete cascade,
  object_type text not null check (object_type in ('workspace', 'space', 'node')),
  object_id text not null,
  relation_rank smallint not null check (relation_rank between 0 and 6),
  has_commenter boolean not null default false,
  has_approver boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, principal_id, object_type, object_id)
);

create index if not exists pea_ws_principal_type_idx
  on principal_effective_access (workspace_id, principal_id, object_type, relation_rank);

create index if not exists pea_ws_object_idx
  on principal_effective_access (workspace_id, object_type, object_id);

-- 2. 空间级信任阶梯与异常行为熔断器（取代全局单一标量限制）
create table if not exists agent_space_trust (
  workspace_id text not null references workspaces(id) on delete cascade,
  principal_id text not null references principals(id) on delete cascade,
  space_id text not null references spaces(id) on delete cascade,
  trust_level smallint not null default 0 check (trust_level between 0 and 4),
  consecutive_rejections integer not null default 0,
  frozen_until timestamptz,
  freeze_reason text,
  trust_reset_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, principal_id, space_id)
);

create index if not exists agent_space_trust_ws_principal_idx
  on agent_space_trust (workspace_id, principal_id);

-- 3. 工作区全局 Agent 急停开关（Kill Switch / Freeze Switch）
alter table workspaces
  add column if not exists agents_frozen boolean not null default false,
  add column if not exists agents_frozen_at timestamptz,
  add column if not exists agents_frozen_by text;

-- 4. 审计链外部锚点（防整链替换）
create table if not exists audit_anchors (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  anchor_seq bigint not null,
  head_hash text not null,
  change_count integer not null default 0,
  external_ref text,
  created_by text references principals(id),
  created_at timestamptz not null default now()
);

create index if not exists audit_anchors_ws_seq_idx
  on audit_anchors (workspace_id, anchor_seq desc);

-- 5. 双主体委托审计（RFC 8693 act_by）、A2A 委托链、客户端 IP/UA 与凭据失活策略
alter table changes
  add column if not exists act_by text,
  add column if not exists delegation_chain jsonb,
  add column if not exists ip_addr text,
  add column if not exists user_agent text;

alter table credentials
  add column if not exists last_used_ip text,
  add column if not exists last_used_ua text,
  add column if not exists inactivity_days integer;

alter table principals
  add column if not exists last_active_at timestamptz,
  add column if not exists inactivity_freeze_days integer;

-- 6. Agent 任务表（支持有/无 nodeId 派发、完整任务生命周期、受限 A2A 子委托与 MCP Tasks 扩展）
create table if not exists agent_tasks (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  assignee_agent_id text not null references principals(id) on delete cascade,
  delegated_by_principal_id text not null references principals(id),
  invoker_human_id text references principals(id),
  delegation_depth smallint not null default 0 check (delegation_depth between 0 and 4),
  parent_task_id text references agent_tasks(id) on delete set null,
  node_id text references nodes(id) on delete set null,
  space_id text references spaces(id) on delete set null,
  title text not null,
  instructions text not null,
  scope_grant jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'input_required', 'completed', 'failed', 'cancelled')),
  progress_percent smallint,
  progress_message text,
  session_id text references agent_sessions(id) on delete set null,
  result_summary text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists agent_tasks_ws_assignee_idx
  on agent_tasks (workspace_id, assignee_agent_id, status, updated_at desc);

create index if not exists agent_tasks_ws_node_idx
  on agent_tasks (workspace_id, node_id) where node_id is not null;

-- 7. Critic Agent 只读初审批注（人类保留最终 approve/reject 权）
create table if not exists proposal_reviews (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  proposal_id text not null references proposals(id) on delete cascade,
  reviewer_principal_id text not null references principals(id),
  reviewer_kind text not null check (reviewer_kind in ('human', 'agent', 'service')),
  verdict text not null check (verdict in ('pass', 'warn', 'block_recommended')),
  risk_summary text not null,
  findings jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists proposal_reviews_proposal_idx
  on proposal_reviews (workspace_id, proposal_id, created_at desc);

-- 8. 空间协作准则（将人类驳回理由与团队隐性规则沉淀为持久约束，馈送给进入该空间的 Agent）
create table if not exists space_guidelines (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  space_id text not null references spaces(id) on delete cascade,
  title text not null,
  rule_text text not null,
  source_proposal_id text references proposals(id) on delete set null,
  created_by text not null references principals(id),
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists space_guidelines_ws_space_idx
  on space_guidelines (workspace_id, space_id, enabled);

-- 9. H1/H2 语义分块向量表 + 依赖级联过期字段
create table if not exists node_chunks (
  id text primary key,
  node_id text not null references nodes(id) on delete cascade,
  workspace_id text not null references workspaces(id) on delete cascade,
  space_id text not null,
  chunk_index integer not null,
  heading_path text not null default '',
  content text not null,
  content_hash text not null,
  model text not null,
  dimensions integer not null check (dimensions > 0 and dimensions <= 4096),
  embedding double precision[] not null,
  updated_at timestamptz not null default now()
);

create index if not exists node_chunks_ws_node_idx
  on node_chunks (workspace_id, node_id, chunk_index);

create index if not exists node_chunks_ws_space_model_idx
  on node_chunks (workspace_id, space_id, model);

alter table nodes
  add column if not exists stale_reason text,
  add column if not exists tainted_by_node_id text;

-- 10. PostgreSQL Row-Level Security (RLS) 多租户纵深隔离（安全兼容未设置上下文的引导/鉴权查询）
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'spaces',
    'nodes',
    'edges',
    'changes',
    'proposals',
    'grants',
    'node_comments',
    'node_revisions',
    'agent_sessions',
    'agent_tasks',
    'proposal_reviews',
    'space_guidelines',
    'principal_effective_access',
    'agent_space_trust',
    'audit_anchors',
    'node_chunks'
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
