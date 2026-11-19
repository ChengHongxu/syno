-- 0024: M6-6 桌面端（Tauri）辅助表 + 离线缓存策略

-- 离线同步检查点：记录每个客户端最后同步到哪条 change seq，断线重连时增量拉取。
create table if not exists sync_checkpoints (
  id              text primary key,
  workspace_id    text not null references workspaces(id) on delete cascade,
  principal_id    text not null references principals(id) on delete cascade,
  device_id       text not null,              -- 客户端自生成 UUID
  last_seq        bigint not null default 0,
  last_synced_at  timestamptz not null default now(),
  user_agent      text,
  unique (workspace_id, principal_id, device_id)
);

create index if not exists idx_sync_checkpoints_ws_principal
  on sync_checkpoints (workspace_id, principal_id);

-- 推送通知令牌（桌面端原生通知）
create table if not exists push_tokens (
  id              text primary key,
  principal_id    text not null references principals(id) on delete cascade,
  device_id       text not null,
  platform        text not null check (platform in ('tauri','web','ios','android')),
  token           text not null unique,
  enabled         boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- 离线草稿队列（客户端保存本地，待网络恢复后批量提交）
-- 实际内容由客户端本地 SQLite 管理；此表仅记录提交后的去重令牌，防止重放。
create table if not exists offline_submission_tokens (
  token           text primary key,              -- 客户端生成的幂等令牌
  workspace_id    text not null references workspaces(id) on delete cascade,
  principal_id    text not null references principals(id) on delete cascade,
  submitted_at    timestamptz not null default now(),
  op_count        integer not null default 0
);

create index if not exists idx_offline_tokens_ws
  on offline_submission_tokens (workspace_id, submitted_at desc);
