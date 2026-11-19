-- 0020: 公开分享链接（节点级 / 空间级，支持访问密码、有效期、SEO 收录控制）与访客评论（M5）

create table if not exists share_links (
  id               text primary key,
  workspace_id     text not null references workspaces(id) on delete cascade,
  token            text not null unique,
  target_type      text not null check (target_type in ('node', 'space')),
  target_id        text not null,
  space_id         text not null references spaces(id) on delete cascade,
  node_id          text references nodes(id) on delete cascade,
  title            text not null default '',
  include_children boolean not null default true,
  allow_comments   boolean not null default false,
  allow_indexing   boolean not null default true,
  password_hash    text,
  password_version integer not null default 1,
  expires_at       timestamptz,
  view_count       bigint not null default 0,
  last_viewed_at   timestamptz,
  created_by       text not null references principals(id),
  revoked_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists idx_share_links_workspace_target
  on share_links (workspace_id, target_type, target_id, created_at desc);

create index if not exists idx_share_links_space
  on share_links (workspace_id, space_id, created_at desc);

create table if not exists share_comments (
  id             text primary key,
  workspace_id   text not null references workspaces(id) on delete cascade,
  share_id       text not null references share_links(id) on delete cascade,
  node_id        text not null references nodes(id) on delete cascade,
  block_id       text,
  author_name    text not null,
  author_contact text,
  body           text not null,
  ip_hash        text,
  status         text not null default 'visible' check (status in ('visible', 'hidden')),
  created_at     timestamptz not null default now()
);

create index if not exists idx_share_comments_node_visible
  on share_comments (share_id, node_id, status, created_at asc);

create index if not exists idx_share_comments_workspace_node
  on share_comments (workspace_id, node_id, created_at desc);

create index if not exists idx_share_comments_ip_rate
  on share_comments (ip_hash, created_at desc)
  where ip_hash is not null;
