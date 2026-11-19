-- 0021: M6-3 计费 — 席位 + Agent 配额计量
-- 设计原则：不按 token 转售；按工作空间席位（人类成员数）+ Agent 活跃写操作数计费。

-- 计划定义（由系统管理员预置，不由用户创建）
create table if not exists billing_plans (
  id           text primary key,               -- 'free' | 'pro' | 'team' | 'enterprise'
  name         text not null,
  max_seats    integer,                         -- null = 无限制
  max_agents   integer,
  max_writes_per_agent_day integer,            -- null = 无限制
  price_monthly_cny numeric(10,2),
  created_at   timestamptz not null default now()
);

-- 插入默认计划
insert into billing_plans (id, name, max_seats, max_agents, max_writes_per_agent_day, price_monthly_cny)
values
  ('free',       '免费版',    1,    2,    200,  0),
  ('pro',        '专业版',    5,    10,   2000, 29),
  ('team',       '团队版',    30,   50,   null, 99),
  ('enterprise', '企业版',    null, null, null, null)
on conflict (id) do nothing;

-- 工作空间订阅状态
create table if not exists billing_subscriptions (
  id              text primary key,
  workspace_id    text not null unique references workspaces(id) on delete cascade,
  plan_id         text not null references billing_plans(id),
  status          text not null default 'active'
                  check (status in ('active','past_due','canceled','trialing')),
  trial_ends_at   timestamptz,
  period_start    timestamptz not null default now(),
  period_end      timestamptz,                  -- null = 月付无固定到期
  canceled_at     timestamptz,
  external_ref    text,                         -- 外部支付平台订单号（可选）
  updated_by      text references principals(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- 自动为每个已有工作空间建免费计划订阅
insert into billing_subscriptions (id, workspace_id, plan_id)
select
  'bs_' || id,
  id,
  'free'
from workspaces
on conflict (workspace_id) do nothing;

-- 席位快照（每天定时更新，用于计费与超额告警）
create table if not exists seat_usage_snapshots (
  id              text primary key,
  workspace_id    text not null references workspaces(id) on delete cascade,
  snapshotted_at  timestamptz not null default now(),
  human_count     integer not null,
  agent_count     integer not null,
  plan_id         text not null
);

create index if not exists idx_seat_snapshots_ws
  on seat_usage_snapshots (workspace_id, snapshotted_at desc);

-- 计费事件日志（调整套餐、逾期等）
create table if not exists billing_events (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  kind         text not null,  -- 'plan_changed' | 'seat_exceeded' | 'quota_exceeded' | 'payment_failed'
  payload      jsonb not null default '{}',
  created_by   text references principals(id),
  created_at   timestamptz not null default now()
);

create index if not exists idx_billing_events_ws
  on billing_events (workspace_id, created_at desc);
