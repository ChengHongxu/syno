-- M3 收件箱四类：待批提案（已有 proposals）、提及（node_mentions）、过期知识（nodes 时效与复盘期）、失败任务（agent_sessions 失败态与确认）。

-- 1. 节点时效与验证签署元信息（docs/01-product-thesis.md：verified 具名签署 + review_due_at 到期自动降级为 stale 进入收件箱）
alter table nodes
  add column if not exists verified_by    text references principals(id) on delete set null,
  add column if not exists verified_at    timestamptz,
  add column if not exists review_due_at  timestamptz;

create index if not exists nodes_ws_stale_idx
  on nodes(workspace_id, review_state)
  where deleted_at is null;

create index if not exists nodes_ws_due_idx
  on nodes(workspace_id, review_due_at)
  where deleted_at is null and review_due_at is not null;

-- 2. 块级主体提及索引（从 nodes.doc 的 /u/<principalId> 链接或 @handle 提取，支持已读状态）
create table if not exists node_mentions (
  id                    text primary key,
  workspace_id          text not null references workspaces(id) on delete cascade,
  source_node_id        text not null references nodes(id) on delete cascade,
  block_id              text not null,
  target_principal_id   text not null references principals(id) on delete cascade,
  author_principal_id   text not null references principals(id) on delete cascade,
  snippet               text not null default '',
  read_at               timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (source_node_id, block_id, target_principal_id)
);

create index if not exists node_mentions_target_idx
  on node_mentions(workspace_id, target_principal_id, created_at desc);

create index if not exists node_mentions_source_idx
  on node_mentions(source_node_id);

-- 3. Agent 会话失败状态与收件箱确认归档
do $$
begin
  alter table agent_sessions drop constraint if exists agent_sessions_status_check;
  alter table agent_sessions
    add constraint agent_sessions_status_check
    check (status in ('open', 'closed', 'reverted', 'failed'));
end $$;

alter table agent_sessions
  add column if not exists error_message    text,
  add column if not exists failed_op        text,
  add column if not exists target_node_id   text references nodes(id) on delete set null,
  add column if not exists acknowledged_at  timestamptz,
  add column if not exists acknowledged_by  text references principals(id) on delete set null;

create index if not exists agent_sessions_failed_idx
  on agent_sessions(workspace_id, status, created_at desc);
