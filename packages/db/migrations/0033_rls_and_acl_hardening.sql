-- The runtime role is provisioned by Compose. Local deployments may use the
-- non-superuser owner with FORCE RLS, or provision syno_app before migrating.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'syno_app') then
    if exists (select 1 from pg_roles where rolname = 'syno_app' and
               (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))
       or pg_has_role('syno_app', current_user, 'member') then
      raise exception 'syno_app must be an unprivileged role independent of the schema owner';
    end if;
    grant usage on schema public to syno_app;
    grant select, insert, update, delete on all tables in schema public to syno_app;
    grant usage on all sequences in schema public to syno_app;
    alter default privileges in schema public grant select, insert, update, delete on tables to syno_app;
    alter default privileges in schema public grant usage on sequences to syno_app;
    if to_regclass('public.schema_migrations') is not null then
      revoke insert, update, delete on schema_migrations from syno_app;
    end if;
    revoke insert, update, delete on billing_plans from syno_app;
  end if;
end $$;

select set_config('app.rls_bypass', 'on', true);

create function workspace_in_context(workspace text) returns boolean
language sql stable parallel safe as $$
  select nullif(current_setting('app.workspace_id', true), '') = workspace
      or current_setting('app.rls_bypass', true) = 'on'
$$;

do $$
declare
  table_name text;
  tenant_predicate text;
begin
  for table_name, tenant_predicate in
    select c.relname, 'workspace_in_context(workspace_id)'
      from pg_class c
      join pg_namespace ns on ns.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid
     where ns.nspname = 'public' and c.relkind in ('r', 'p')
       and a.attname = 'workspace_id' and not a.attisdropped
    union all
    select * from (values
      ('workspaces', 'workspace_in_context(id)'),
      ('credentials', 'exists (select 1 from principals p where p.id = credentials.principal_id)'),
      ('human_sessions', 'exists (select 1 from principals p where p.id = human_sessions.principal_id)'),
      ('push_tokens', 'exists (select 1 from principals p where p.id = push_tokens.principal_id)'),
      ('sso_sessions', 'exists (select 1 from principals p where p.id = sso_sessions.principal_id)'),
      ('organizations', 'workspace_in_context(null) or exists (select 1 from workspaces w where w.organization_id = organizations.id)'),
      ('organization_members', 'workspace_in_context(null) or exists (select 1 from workspaces w where w.organization_id = organization_members.organization_id)'),
      ('sso_connections', 'workspace_in_context(null) or exists (select 1 from workspaces w where w.organization_id = sso_connections.organization_id)')
    ) as indirect
  loop
    if exists (select 1 from pg_policies where schemaname = 'public'
                and tablename = table_name and policyname = table_name || '_workspace_isolation') then
      execute format('drop policy %I on public.%I', table_name || '_workspace_isolation', table_name);
    end if;
    execute format('alter table public.%I enable row level security', table_name);
    execute format('alter table public.%I force row level security', table_name);
    execute format('create policy %I on public.%I using (%s) with check (%s)',
      table_name || '_tenant_isolation', table_name, tenant_predicate, tenant_predicate);
  end loop;
end $$;

delete from grants g
using principals p
where g.subject = 'principal:' || p.id
  and g.relation = 'owner' and p.kind = 'agent';

create function enforce_grant_owner_subject() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare
  subject_kind text;
begin
  select p.kind into subject_kind from principals p
   where p.workspace_id = new.workspace_id and p.id = substring(new.subject from 11)
     and new.subject = 'principal:' || p.id for share;
  if subject_kind is null or subject_kind = 'agent' then
    raise exception 'owner grants require a non-agent principal in the workspace' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger grants_owner_subject
before insert or update of workspace_id, subject, relation on grants
for each row when (new.relation = 'owner') execute function enforce_grant_owner_subject();

create function enforce_agent_no_owner_grant() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  if exists (select 1 from grants g where g.workspace_id = new.workspace_id
              and g.subject = 'principal:' || new.id and g.relation = 'owner') then
    raise exception 'agent principals cannot hold owner grants' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger agents_no_owner_grant
before insert or update of workspace_id, id, kind on principals
for each row when (new.kind = 'agent') execute function enforce_agent_no_owner_grant();

-- Include the target itself for trash operations. Inheritance always stops at
-- the first deleted ancestor and never leaves the target's space or workspace.
create function node_acl_ancestors(target_workspace text, target_space text, target_id text, target_parent text)
returns table (id text, depth integer)
language sql stable parallel safe as $$
  with recursive ancestor(id, parent_id, depth, visited) as (
    select target_id, target_parent, 0, array[target_id]
    union all
    select p.id, p.parent_id, a.depth + 1, a.visited || p.id
      from ancestor a join nodes p on p.id = a.parent_id
     where p.workspace_id = target_workspace and p.space_id = target_space
       and p.deleted_at is null and a.depth < 16 and not (p.id = any(a.visited))
  )
  select a.id, a.depth from ancestor a
$$;

create function refresh_principal_effective_access(ws text, principal text) returns integer
language plpgsql as $$
declare
  affected integer;
begin
  perform pg_advisory_xact_lock(hashtext('pea:' || ws || ':' || principal));
  delete from principal_effective_access where workspace_id = ws and principal_id = principal;

  with active_grants as materialized (
    select g.object, g.relation,
           case g.relation when 'viewer' then 1 when 'commenter' then 2 when 'approver' then 2
             when 'editor' then 3 when 'publisher' then 4 when 'owner' then 5 end as rank
      from grants g join principals p on p.workspace_id = g.workspace_id and p.id = principal
     where g.workspace_id = ws and g.subject = 'principal:' || principal
       and (g.expires_at is null or g.expires_at > now())
  ), effective as (
    select 'workspace' as object_type, ws as object_id, g.relation, g.rank
      from active_grants g where g.object = 'workspace:' || ws
    union all
    select 'space', s.id, g.relation, g.rank
      from spaces s join active_grants g on g.object in ('workspace:' || ws, 'space:' || s.id)
     where s.workspace_id = ws
    union all
    select 'node', n.id, g.relation, g.rank
      from active_grants direct
      join nodes n on direct.object = 'node:' || n.id and n.workspace_id = ws
      join active_grants g on g.object in ('workspace:' || ws, 'space:' || n.space_id)
        or g.object in (select 'node:' || a.id from node_acl_ancestors(ws, n.space_id, n.id, n.parent_id) a)
  )
  insert into principal_effective_access
    (workspace_id, principal_id, object_type, object_id, relation_rank, has_commenter, has_approver)
  select ws, principal, object_type, object_id, max(rank),
         bool_or(relation = 'commenter' or rank >= 3), bool_or(relation = 'approver' or rank >= 3)
    from effective group by object_type, object_id;
  get diagnostics affected = row_count;
  return affected;
end;
$$;

select refresh_principal_effective_access(workspace_id, id) from principals;
