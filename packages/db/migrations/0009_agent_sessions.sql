-- M2-A：Agent 会话。一次任务 = 一组 change，可整体撤销。
-- changes.session_id 此前是悬空字段，这里补 FK；为了不破坏既有数据，
-- 用 ADD CONSTRAINT IF NOT EXISTS 的等价写法（PG 无此语法，用 do block）。

create table if not exists agent_sessions (
  id            text primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  principal_id  text not null references principals(id) on delete cascade,
  title         text not null default '',
  status        text not null default 'open'
                  check (status in ('open','closed','reverted')),
  started_at    timestamptz not null default now(),
  closed_at     timestamptz,
  created_at    timestamptz not null default now()
);
create index if not exists agent_sessions_ws_idx on agent_sessions(workspace_id, created_at desc);
create index if not exists agent_sessions_principal_idx on agent_sessions(principal_id, created_at desc);

-- 给 changes.session_id 补外键。既有数据里 session_id 都是 NULL，约束可安全添加。
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'changes_session_id_fkey'
  ) then
    alter table changes
      add constraint changes_session_id_fkey
      foreign key (session_id) references agent_sessions(id) on delete set null;
  end if;
end $$;
