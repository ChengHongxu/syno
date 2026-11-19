-- M3 事件订阅：事务性 outbox + webhook 订阅与投递记录（docs/02-architecture.md §6.5）
--
-- 设计原则：
-- 1. 每次业务变更落入 changes 表（applied / pending_approval）时，同事务写入 outbox_events，保证事件零丢失。
-- 2. webhook_subscriptions 保存目标 URL、HMAC-SHA256 签名密钥与编译后的事件过滤 DSL（空间/节点类型/操作通配/风险等级/主体类型）。
-- 3. webhook_deliveries 保存每次出站投递的状态码、耗时、请求载荷与失败退避重试计划，供审计与排障复核。

create table if not exists outbox_events (
  seq             bigserial primary key,
  id              text not null unique,
  workspace_id    text not null references workspaces(id) on delete cascade,
  change_id       text not null references changes(id) on delete cascade,
  op              text not null,
  change_status   text not null default 'applied',
  risk_class      smallint not null,
  actor_id        text not null references principals(id),
  actor_kind      text not null,
  space_id        text,
  node_id         text,
  node_type       text,
  node_title      text,
  payload         jsonb not null default '{}'::jsonb,
  status          text not null default 'pending' check (status in ('pending', 'processed', 'failed')),
  created_at      timestamptz not null default now(),
  processed_at    timestamptz
);

create index if not exists outbox_events_pending_idx
  on outbox_events(status, seq)
  where status = 'pending';

create index if not exists outbox_events_workspace_seq_idx
  on outbox_events(workspace_id, seq desc);

create table if not exists webhook_subscriptions (
  id                text primary key,
  workspace_id      text not null references workspaces(id) on delete cascade,
  name              text not null,
  description       text not null default '',
  target_url        text not null,
  signing_secret    text not null,
  filter_dsl        text not null default '',
  filter_ast        jsonb not null default '{}'::jsonb,
  enabled           boolean not null default true,
  allow_local       boolean not null default false,
  created_by        text not null references principals(id),
  last_triggered_at timestamptz,
  last_status_code  integer,
  failure_count     integer not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists webhook_subscriptions_workspace_idx
  on webhook_subscriptions(workspace_id, created_at desc);

create table if not exists webhook_deliveries (
  id               text primary key,
  workspace_id     text not null references workspaces(id) on delete cascade,
  subscription_id  text not null references webhook_subscriptions(id) on delete cascade,
  outbox_id        text references outbox_events(id) on delete set null,
  event_op         text not null,
  is_test          boolean not null default false,
  status           text not null default 'pending' check (status in ('pending', 'success', 'failed', 'dead')),
  attempt          integer not null default 1,
  max_attempts     integer not null default 3,
  http_status      integer,
  duration_ms      integer,
  request_body     jsonb not null default '{}'::jsonb,
  response_excerpt text,
  error_message    text,
  next_retry_at    timestamptz,
  delivered_at     timestamptz,
  created_at       timestamptz not null default now()
);

create index if not exists webhook_deliveries_sub_idx
  on webhook_deliveries(subscription_id, created_at desc);

create index if not exists webhook_deliveries_retry_idx
  on webhook_deliveries(status, next_retry_at)
  where status in ('pending', 'failed');
