-- 提案表：中高风险操作的审批流程
-- 每个提案包含一组待执行的变更，关联到 changes 表

create table proposals (
  id text primary key,
  workspace_id text not null references workspaces(id),
  session_id text,
  author_id text not null,  -- principal.id
  title text not null,
  rationale text,  -- 提案理由
  risk_class int not null,
  status text not null default 'open' check (status in ('open', 'approved', 'rejected', 'partial', 'applied')),
  reviewed_by text,  -- principal.id of reviewer
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

create index proposals_workspace_status_idx on proposals(workspace_id, status, created_at desc);
create index proposals_author_idx on proposals(author_id, created_at desc);
create index proposals_session_idx on proposals(session_id) where session_id is not null;
