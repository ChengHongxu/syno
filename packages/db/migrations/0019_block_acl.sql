-- 0019: 块级权限例外表（block_acl）
-- 默认继承所在节点的 grants 权限；仅对需要「单独隐藏（deny_read）」或「单独只读锁定（deny_write）」的块登记例外。

create table if not exists block_acl (
  id            text primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  node_id       text not null references nodes(id) on delete cascade,
  block_id      text not null,
  subject       text not null, -- 'principal:<ULID>' | 'agent:*'
  effect        text not null check (effect in ('deny_read', 'deny_write')),
  note          text,
  created_by    text not null references principals(id),
  created_at    timestamptz not null default now(),
  unique (node_id, block_id, subject)
);

create index if not exists idx_block_acl_node on block_acl (workspace_id, node_id);
create index if not exists idx_block_acl_subject on block_acl (workspace_id, subject);
