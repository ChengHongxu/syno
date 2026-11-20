-- 0026: N6-A 页面/块级评论线程与页面历史版本快照

create table if not exists node_comments (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  node_id      text not null references nodes(id) on delete cascade,
  parent_id    text references node_comments(id) on delete cascade,
  block_id     text,
  quote        text,
  author_id    text not null references principals(id),
  body         text not null,
  status       text not null default 'open' check (status in ('open', 'resolved')),
  resolved_by  text references principals(id),
  resolved_at  timestamptz,
  deleted_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists idx_node_comments_node
  on node_comments (workspace_id, node_id, created_at asc) where deleted_at is null;

create index if not exists idx_node_comments_parent
  on node_comments (parent_id, created_at asc) where parent_id is not null and deleted_at is null;

create table if not exists node_revisions (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  node_id      text not null references nodes(id) on delete cascade,
  title        text not null,
  doc          jsonb,
  props        jsonb not null default '{}'::jsonb,
  author_id    text references principals(id),
  reason       text not null default 'auto', -- 'auto' | 'manual' | 'pre_restore' | 'restore'
  created_at   timestamptz not null default now()
);

create index if not exists idx_node_revisions_node
  on node_revisions (workspace_id, node_id, created_at desc);
