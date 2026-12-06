-- 0028: Phase C 混合检索向量存储与可选 ParadeDB (pg_search BM25 + pgvector) 自适应启用
-- 遵守 Expand-and-Contract 策略：在标准 PostgreSQL 18 上零破坏运行，若宿主机为 ParadeDB 则自动启用 vector/pg_search。

create table if not exists node_embeddings (
  node_id text primary key references nodes(id) on delete cascade,
  workspace_id text not null references workspaces(id) on delete cascade,
  space_id text not null,
  model text not null,
  dimensions integer not null check (dimensions > 0 and dimensions <= 4096),
  content_hash text not null,
  embedding double precision[] not null,
  updated_at timestamptz not null default now()
);

create index if not exists node_embeddings_ws_space_idx
  on node_embeddings (workspace_id, space_id, model);

create index if not exists node_embeddings_ws_updated_idx
  on node_embeddings (workspace_id, updated_at desc);

create or replace function syno_cosine_similarity(
  a double precision[],
  b double precision[]
)
returns double precision
language sql
immutable
parallel safe
as $$
  select case
    when a is null
      or b is null
      or coalesce(array_length(a, 1), 0) = 0
      or array_length(a, 1) <> array_length(b, 1)
    then 0.0::double precision
    else coalesce(
      (
        select case
          when sqrt(sum(x * x)) = 0.0 or sqrt(sum(y * y)) = 0.0 then 0.0::double precision
          else sum(x * y) / (sqrt(sum(x * x)) * sqrt(sum(y * y)))
        end
        from unnest(a, b) as t(x, y)
      ),
      0.0::double precision
    )
  end;
$$;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'vector') then
    execute 'create extension if not exists vector';
    execute 'alter table node_embeddings add column if not exists embedding_vec vector';
  end if;

  if exists (select 1 from pg_available_extensions where name = 'pg_search') then
    execute 'create extension if not exists pg_search';
    if not exists (
      select 1
        from pg_indexes
       where tablename = 'nodes'
         and indexdef ilike '%using bm25%'
    ) then
      execute 'create index nodes_bm25_idx on nodes using bm25 (id, title, plain_text) with (key_field = ''id'')';
    end if;
  end if;
exception
  when others then
    null;
end $$;
