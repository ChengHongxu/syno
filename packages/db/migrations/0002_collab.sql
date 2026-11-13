-- 协作态：Yjs 二进制只用于「恢复在线会话」，不是真相。
-- 真相永远是 nodes.doc 里的块树；这张表可以整体丢弃后从 doc 重建。
create table if not exists node_collab (
  node_id       text primary key references nodes(id) on delete cascade,
  workspace_id  text not null references workspaces(id) on delete cascade,
  state         bytea not null,
  -- 最近一次真正把增量写进块树的主体与序号，用于「谁改的」与断点重放
  last_editor   text,
  last_change_seq bigint,
  updated_at    timestamptz not null default now()
);
create index if not exists node_collab_ws_idx on node_collab(workspace_id, updated_at desc);
