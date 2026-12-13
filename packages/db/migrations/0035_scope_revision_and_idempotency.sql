alter table workspaces
  add column if not exists jarvis_managed boolean not null default false,
  add column if not exists grant_epoch bigint not null default 1;

alter table spaces
  add column if not exists default_scope text not null default 'mixed' check (default_scope in ('personal', 'work', 'mixed')),
  add column if not exists default_classification text not null default 'personal' check (default_classification in ('public', 'personal', 'internal', 'restricted'));

alter table nodes
  add column if not exists revision bigint not null default 1 check (revision >= 1),
  add column if not exists scope text check (scope in ('personal', 'work', 'mixed')),
  add column if not exists classification text check (classification in ('public', 'personal', 'internal', 'restricted'));

alter table principals
  add column if not exists external_ref text,
  add column if not exists allowed_scopes text[] check (allowed_scopes <@ array['personal', 'work', 'mixed']::text[]);

create unique index if not exists principals_ws_external_ref_uidx
  on principals (workspace_id, external_ref) where external_ref is not null;

create table if not exists idempotency_records (
  workspace_id text not null references workspaces(id) on delete cascade,
  principal_id text not null references principals(id) on delete cascade,
  scope_key text not null,
  op_name text not null,
  idempotency_key text not null,
  request_hash text not null,
  status text not null check (status in ('in_progress', 'completed')),
  http_status integer,
  response_body jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (workspace_id, principal_id, scope_key, op_name, idempotency_key)
);
create index if not exists idempotency_records_expiry_idx on idempotency_records (workspace_id, expires_at);
create index if not exists idempotency_records_export_idx
  on idempotency_records (workspace_id, principal_id, (response_body->'ticket'->>'id'))
  where status = 'completed' and op_name = 'ExportMarkdown';

alter table idempotency_records enable row level security;
alter table idempotency_records force row level security;
drop policy if exists idempotency_records_workspace_isolation on idempotency_records;
create policy idempotency_records_workspace_isolation on idempotency_records
  using (workspace_in_context(workspace_id)) with check (workspace_in_context(workspace_id));

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'syno_app') then
    grant select, insert, update, delete on idempotency_records to syno_app;
  end if;
end $$;

-- Cover document, collection, collaboration, and other writers with one revision rule.
create or replace function bump_node_revision() returns trigger language plpgsql as $$
begin
  new.revision := old.revision + 1;
  return new;
end $$;

drop trigger if exists node_revision_before_write on nodes;
create trigger node_revision_before_write before update on nodes
  for each row execute function bump_node_revision();

create or replace function bump_workspace_grant_epoch() returns trigger language plpgsql as $$
begin
  update workspaces set grant_epoch = grant_epoch + 1
    where id = coalesce(new.workspace_id, old.workspace_id);
  return null;
end $$;

drop trigger if exists grants_epoch on grants;
create trigger grants_epoch after insert or update or delete on grants
  for each row execute function bump_workspace_grant_epoch();
drop trigger if exists block_acl_epoch on block_acl;
create trigger block_acl_epoch after insert or update or delete on block_acl
  for each row execute function bump_workspace_grant_epoch();
drop trigger if exists principal_epoch on principals;
create trigger principal_epoch after update of status, allowed_scopes on principals
  for each row when (old.status is distinct from new.status or old.allowed_scopes is distinct from new.allowed_scopes)
  execute function bump_workspace_grant_epoch();
drop trigger if exists space_scope_epoch on spaces;
create trigger space_scope_epoch after update of default_scope, default_classification on spaces
  for each row when (old.default_scope is distinct from new.default_scope or old.default_classification is distinct from new.default_classification)
  execute function bump_workspace_grant_epoch();
drop trigger if exists node_scope_epoch on nodes;
create trigger node_scope_epoch after update of scope, classification, space_id, parent_id, deleted_at on nodes
  for each row when (old.scope is distinct from new.scope or old.classification is distinct from new.classification
    or old.space_id is distinct from new.space_id or old.parent_id is distinct from new.parent_id
    or old.deleted_at is distinct from new.deleted_at)
  execute function bump_workspace_grant_epoch();
