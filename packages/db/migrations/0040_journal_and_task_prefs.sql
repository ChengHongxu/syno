create table if not exists user_daily_prefs (
  principal_id text primary key references principals(id) on delete cascade,
  workspace_id text not null references workspaces(id) on delete cascade,
  journal_space_id text references spaces(id) on delete set null,
  journal_parent_id text references nodes(id) on delete set null,
  journal_template_id text references workspace_templates(id) on delete set null,
  journal_tag text not null default '日记',
  task_collection_id text references nodes(id) on delete set null,
  task_status_field_id text,
  task_due_date_field_id text,
  calendar_show_lunar boolean not null default true,
  calendar_show_week_numbers boolean not null default true,
  updated_at timestamptz not null default now()
);
create index if not exists user_daily_prefs_ws_idx on user_daily_prefs (workspace_id);

alter table user_daily_prefs enable row level security;
alter table user_daily_prefs force row level security;
drop policy if exists user_daily_prefs_workspace_isolation on user_daily_prefs;
create policy user_daily_prefs_workspace_isolation on user_daily_prefs
  using (workspace_in_context(workspace_id)) with check (workspace_in_context(workspace_id));
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'syno_app') then
    grant select, insert, update, delete on user_daily_prefs to syno_app;
  end if;
end $$;

create index if not exists nodes_ws_journal_date_idx
  on nodes (workspace_id, space_id, (props->>'journalDate'))
  where type = 'doc' and deleted_at is null and props ? 'journalDate';
