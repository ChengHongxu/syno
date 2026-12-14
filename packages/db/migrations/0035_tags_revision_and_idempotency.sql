alter table workspaces
  add column if not exists scheduled_dispatch_enabled boolean not null default true,
  add column if not exists grant_epoch bigint not null default 1;

alter table spaces
  add column if not exists default_tags text[] not null default '{}'::text[],
  add column if not exists default_sensitivity text not null default 'normal'
    check (default_sensitivity in ('public', 'normal', 'confidential', 'restricted'));

alter table nodes
  add column if not exists revision bigint not null default 1 check (revision >= 1),
  add column if not exists tags text[] not null default '{}'::text[],
  add column if not exists sensitivity text
    check (sensitivity in ('public', 'normal', 'confidential', 'restricted'));

create index if not exists nodes_ws_tags_gin_idx on nodes using gin (tags);

alter table principals
  add column if not exists external_ref text,
  add column if not exists allow_tags text[],
  add column if not exists deny_tags text[] not null default '{}'::text[];

create unique index if not exists principals_ws_external_ref_uidx
  on principals (workspace_id, external_ref) where external_ref is not null;

create or replace function merge_distinct_tags(a text[], b text[])
returns text[] language sql immutable parallel safe as $$
  select coalesce(array_agg(tag order by first_position), '{}')
    from (select tag, min(position) as first_position
            from unnest(coalesce(a, '{}') || coalesce(b, '{}')) with ordinality as t(tag, position)
           where tag <> '' group by tag) distinct_tags
$$;

create or replace function subject_allows_tags(ws text, subj text, item_tags text[])
returns boolean language sql stable parallel safe as $$
  select case when subj not like 'principal:%' then true else exists (
    select 1 from principals p
     where p.workspace_id = ws and p.id = substring(subj from 11) and p.status = 'active'
       and (p.kind = 'human' or (not (p.deny_tags && coalesce(item_tags, '{}'))
         and (p.allow_tags is null or p.allow_tags && coalesce(item_tags, '{}'))))
  ) end
$$;

-- Legacy metadata may contain short comma-delimited strings as well as arrays.
create or replace function tags_from_props(props jsonb)
returns text[] language sql immutable parallel safe as $$
  select coalesce(array_agg(tag order by first_position), '{}') from (
    select tag, min(position) as first_position
      from (
        select btrim(regexp_replace(regexp_replace(btrim(value), '^#+', ''), '[[:space:]]+', ' ', 'g')) as tag, position
          from jsonb_array_elements_text(case jsonb_typeof(props->'tags')
            when 'array' then props->'tags'
            when 'string' then to_jsonb(string_to_array(props->>'tags', ','))
            else '[]'::jsonb end) with ordinality as t(value, position)
      ) normalized
     where tag <> '' group by tag
  ) distinct_tags
$$;

update nodes set tags = tags_from_props(props),
  props = case when cardinality(tags_from_props(props)) > 0
    then jsonb_set(props, '{tags}', to_jsonb(tags_from_props(props))) else props - 'tags' end
  where props ? 'tags' and (tags is distinct from tags_from_props(props)
    or props->'tags' is distinct from to_jsonb(tags_from_props(props)));

-- Keep the compatibility property in sync when older writers change it directly.
create or replace function sync_node_tags() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.tags = '{}' and new.props ? 'tags' then
      new.tags := tags_from_props(new.props);
    end if;
  elsif new.tags is not distinct from old.tags and new.props->'tags' is distinct from old.props->'tags' then
    new.tags := tags_from_props(new.props);
  end if;
  new.props := case when cardinality(new.tags) > 0
    then jsonb_set(new.props, '{tags}', to_jsonb(new.tags)) else new.props - 'tags' end;
  return new;
end $$;

drop trigger if exists node_tags_before_write on nodes;
create trigger node_tags_before_write before insert or update of tags, props on nodes
  for each row execute function sync_node_tags();

create table if not exists idempotency_records (
  workspace_id text not null references workspaces(id) on delete cascade,
  principal_id text not null references principals(id) on delete cascade,
  context_key text not null,
  op_name text not null,
  idempotency_key text not null,
  request_hash text not null,
  status text not null check (status in ('in_progress', 'completed')),
  http_status integer,
  response_body jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (workspace_id, principal_id, context_key, op_name, idempotency_key)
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
create trigger principal_epoch after update of status, allow_tags, deny_tags on principals
  for each row when (old.status is distinct from new.status or old.allow_tags is distinct from new.allow_tags or old.deny_tags is distinct from new.deny_tags)
  execute function bump_workspace_grant_epoch();
drop trigger if exists space_tags_epoch on spaces;
create trigger space_tags_epoch after update of default_tags, default_sensitivity on spaces
  for each row when (old.default_tags is distinct from new.default_tags or old.default_sensitivity is distinct from new.default_sensitivity)
  execute function bump_workspace_grant_epoch();
drop trigger if exists node_tags_epoch on nodes;
create trigger node_tags_epoch after update on nodes
  for each row when (old.tags is distinct from new.tags or old.sensitivity is distinct from new.sensitivity
    or old.space_id is distinct from new.space_id or old.parent_id is distinct from new.parent_id
    or old.deleted_at is distinct from new.deleted_at)
  execute function bump_workspace_grant_epoch();
