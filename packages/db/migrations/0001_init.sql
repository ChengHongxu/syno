-- Syno M0 schema
-- 约定：所有表带 workspace_id（多租户是存储事实，不是首版功能）；
--      所有时间用 timestamptz；所有 id 是应用层生成的 ULID（26 位）。

-- 标题模糊检索用；M1 起换 pg_search(pdb.jieba) + pgvector 做混合检索
create extension if not exists pg_trgm;

create table if not exists workspaces (
  id          text primary key,
  slug        text not null unique,
  name        text not null,
  created_at  timestamptz not null default now()
);

create table if not exists spaces (
  id            text primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  name          text not null,
  sort_key      text not null,
  created_by    text not null,
  created_at    timestamptz not null default now()
);
create index if not exists spaces_ws_idx on spaces(workspace_id, sort_key);

-- 主体：人、Agent、服务账号同一张表（D1 的产品前提）
create table if not exists principals (
  id            text primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  kind          text not null check (kind in ('human','agent','service')),
  handle        text not null,
  display_name  text not null,
  email         text,
  avatar_url    text,
  -- agent 专属
  owner_id      text references principals(id),
  agent_kind    text,
  trust_level   smallint not null default 0,
  quota         jsonb not null default '{}'::jsonb,
  status        text not null default 'active' check (status in ('active','suspended','revoked')),
  created_at    timestamptz not null default now(),
  unique (workspace_id, handle)
);
-- Agent 必须有人类/服务 owner；人类自己不需要
create index if not exists principals_owner_idx on principals(owner_id);

-- 凭据：一个主体可以有多个（多台机器）。只存哈希。
create table if not exists credentials (
  id            text primary key,
  principal_id  text not null references principals(id) on delete cascade,
  kind          text not null check (kind in ('pat','password','oauth')),
  label         text not null default '',
  token_hash    text not null unique,
  last_used_at  timestamptz,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now()
);

-- 节点：所有知识的唯一载体（文章/集合/记录/视图都在这里）
create table if not exists nodes (
  id            text primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  space_id      text not null references spaces(id) on delete cascade,
  parent_id     text references nodes(id) on delete cascade,
  type          text not null check (type in ('doc','collection','record','view','canvas','file','link')),
  title         text not null default '',
  props         jsonb not null default '{}'::jsonb,
  doc           jsonb,
  sort_key      text not null,
  created_by    text not null references principals(id),
  updated_by    text not null references principals(id),
  review_state  text not null default 'draft'
                check (review_state in ('draft','proposed','reviewed','verified','stale')),
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists nodes_ws_space_idx on nodes(workspace_id, space_id, sort_key);
create index if not exists nodes_parent_idx on nodes(parent_id, sort_key);
create index if not exists nodes_title_trgm_idx on nodes using gin (title gin_trgm_ops);

-- 授权：Zanzibar 记法。subject/object 用 "type:id"，relation 是谓词。
create table if not exists grants (
  id            text primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  subject       text not null,
  relation      text not null check (relation in ('viewer','commenter','editor','publisher','owner','approver')),
  object        text not null,
  condition     jsonb,
  expires_at    timestamptz,
  granted_by    text not null,
  created_at    timestamptz not null default now(),
  unique (subject, relation, object)
);
create index if not exists grants_object_idx on grants(workspace_id, object);
create index if not exists grants_subject_idx on grants(workspace_id, subject);

-- 变更：append-only + hash 链。这是审计的底座，永不 update payload。
create table if not exists changes (
  seq           bigserial primary key,
  id            text not null unique,
  workspace_id  text not null references workspaces(id) on delete cascade,
  principal_id  text not null references principals(id),
  credential_id text references credentials(id),
  session_id    text,
  node_id       text,
  op            text not null,
  risk_class    smallint not null,
  payload       jsonb not null,
  inverse       jsonb,
  status        text not null check (status in ('applied','pending_approval','rejected','reverted')),
  prev_hash     text,
  hash          text not null,
  created_at    timestamptz not null default now()
);
create index if not exists changes_ws_seq_idx on changes(workspace_id, seq);
create index if not exists changes_session_idx on changes(session_id);
create index if not exists changes_node_idx on changes(node_id);
