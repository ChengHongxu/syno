create table if not exists memories (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  tags text[] not null default '{}'::text[],
  visibility text not null default 'owner' check (visibility in ('owner', 'bot', 'project')),
  sensitivity text not null default 'normal' check (sensitivity in ('public', 'normal', 'confidential', 'restricted')),
  owner_principal_id text not null references principals(id),
  bot_principal_id text references principals(id) on delete set null,
  space_id text references spaces(id) on delete set null,
  kind text not null check (kind in ('fact', 'preference', 'episode', 'procedure-reference')),
  evidence_kind text not null default 'observation' check (evidence_kind in ('observation', 'inference')),
  semantic_key text,
  content text not null,
  content_hash text not null,
  source_refs jsonb not null default '[]'::jsonb,
  confidence double precision check (confidence is null or (confidence >= 0 and confidence <= 1)),
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  status text not null default 'candidate' check (status in ('candidate', 'active', 'superseded', 'rejected', 'deleted')),
  superseded_by_id text references memories(id) on delete set null,
  revision bigint not null default 1 check (revision >= 1),
  producer_principal_id text not null references principals(id),
  producer_kind text not null check (producer_kind in ('human', 'agent', 'service')),
  reviewed_by text references principals(id),
  reviewed_at timestamptz,
  review_reason text,
  invalidation_reason text,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (visibility <> 'bot' or bot_principal_id is not null),
  check (visibility <> 'project' or space_id is not null),
  check (valid_to is null or valid_to >= valid_from)
);
create index if not exists memories_status_idx on memories (workspace_id, status, updated_at desc);
create index if not exists memories_ws_tags_gin_idx on memories using gin (tags);
create index if not exists memories_owner_status_idx on memories (workspace_id, owner_principal_id, status, updated_at desc);
create index if not exists memories_semantic_idx on memories (workspace_id, semantic_key) where semantic_key is not null;

create table if not exists memory_revisions (
  id text primary key,
  memory_id text not null references memories(id) on delete cascade,
  workspace_id text not null references workspaces(id) on delete cascade,
  revision bigint not null,
  status text not null,
  tags text[] not null default '{}'::text[],
  visibility text not null,
  sensitivity text not null,
  bot_principal_id text,
  space_id text,
  kind text not null,
  evidence_kind text not null,
  semantic_key text,
  content text not null,
  source_refs jsonb not null,
  confidence double precision,
  valid_from timestamptz not null,
  valid_to timestamptz,
  actor_id text not null references principals(id),
  reason text,
  created_at timestamptz not null default now(),
  unique (memory_id, revision)
);

alter table changes add column if not exists memory_id text;
alter table changes add column if not exists payload_hash text;
alter table changes add column if not exists inverse_hash text;
alter table changes add column if not exists content_scrubbed_at timestamptz;
create index if not exists changes_memory_idx on changes (workspace_id, memory_id) where memory_id is not null;

create table if not exists domain_events (
  seq bigserial primary key,
  event_id text not null unique,
  workspace_id text not null references workspaces(id) on delete cascade,
  type text not null check (type in ('syno.document.updated', 'syno.memory.updated', 'syno.resource.deleted')),
  subject_ref text not null,
  resource_kind text not null check (resource_kind in ('document', 'memory')),
  resource_id text not null,
  revision bigint not null,
  correlation_id text,
  request_id text,
  tags text[] not null default '{}'::text[],
  sensitivity text not null check (sensitivity in ('public', 'normal', 'confidential', 'restricted')),
  space_id text,
  source_refs jsonb not null default '[]'::jsonb,
  data jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default clock_timestamp(),
  recorded_at timestamptz not null default clock_timestamp()
);
create index if not exists domain_events_workspace_seq_idx on domain_events (workspace_id, seq asc);
create index if not exists domain_events_subject_revision_idx on domain_events (workspace_id, subject_ref, revision desc);
create index if not exists domain_events_deletion_ref_idx on domain_events (workspace_id, (data->>'deletion_ref'))
  where type = 'syno.resource.deleted';

create table if not exists event_subscriptions (
  id text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  principal_id text not null references principals(id) on delete cascade,
  act_by_principal_id text references principals(id) on delete cascade,
  name text not null,
  tag_filter text[],
  tag_match text not null default 'any' check (tag_match in ('any', 'all')),
  types text[],
  acked_seq bigint not null default 0,
  grant_epoch bigint not null default 1,
  cursor_version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists event_subscriptions_principal_idx on event_subscriptions (workspace_id, principal_id);
create unique index if not exists event_subscriptions_name_idx
  on event_subscriptions (workspace_id, principal_id, coalesce(act_by_principal_id, ''), name);

create table if not exists deleted_resources (
  workspace_id text not null references workspaces(id) on delete cascade,
  resource_ref text not null,
  resource_kind text not null check (resource_kind in ('document', 'memory')),
  resource_id text not null,
  deletion_ref text not null unique,
  deleted_revision bigint not null,
  space_id text,
  tags text[] not null default '{}'::text[],
  sensitivity text not null check (sensitivity in ('public', 'normal', 'confidential', 'restricted')),
  deleted_by text not null,
  reason text,
  consumer_acks jsonb not null default '{}'::jsonb,
  deleted_at timestamptz not null default now(),
  primary key (workspace_id, resource_ref)
);

alter table deleted_resources add column if not exists visibility text check (visibility in ('owner', 'bot', 'project'));
alter table deleted_resources add column if not exists owner_principal_id text;
alter table deleted_resources add column if not exists bot_principal_id text;

create index if not exists idempotency_records_memory_export_idx
  on idempotency_records (workspace_id, principal_id, (response_body->'ticket'->>'id'))
  where status = 'completed' and op_name = 'ExportMemory';

do $$
declare table_name text;
begin
  foreach table_name in array array['memories', 'memory_revisions', 'domain_events', 'event_subscriptions', 'deleted_resources'] loop
    execute format('alter table %I enable row level security', table_name);
    execute format('alter table %I force row level security', table_name);
    execute format('drop policy if exists %I on %I', table_name || '_workspace_isolation', table_name);
    execute format('create policy %I on %I using (workspace_in_context(workspace_id)) with check (workspace_in_context(workspace_id))',
      table_name || '_workspace_isolation', table_name);
    if exists (select 1 from pg_roles where rolname = 'syno_app') then
      execute format('grant select, insert, update, delete on %I to syno_app', table_name);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'syno_app') then
    grant usage, select on sequence domain_events_seq_seq to syno_app;
  end if;
end $$;

drop trigger if exists memory_tags_epoch on memories;
create trigger memory_tags_epoch after update on memories for each row when (
  old.tags is distinct from new.tags or old.sensitivity is distinct from new.sensitivity
  or old.visibility is distinct from new.visibility or old.owner_principal_id is distinct from new.owner_principal_id
  or old.bot_principal_id is distinct from new.bot_principal_id or old.space_id is distinct from new.space_id
) execute function bump_workspace_grant_epoch();
