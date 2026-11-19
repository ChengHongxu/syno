-- 0022: M6-4 组织/团队层级 + SSO（SAML / OIDC 外部身份提供方）

-- 组织：多个工作空间的拥有者。一个组织下可挂多个工作空间，成员在组织内共享。
create table if not exists organizations (
  id           text primary key,
  slug         text not null unique,
  name         text not null,
  owner_id     text not null references principals(id),
  created_at   timestamptz not null default now()
);

-- 组织成员（人类主体可属多个组织）
create table if not exists organization_members (
  id              text primary key,
  organization_id  text not null references organizations(id) on delete cascade,
  principal_id    text not null references principals(id) on delete cascade,
  role            text not null default 'member'
                  check (role in ('owner','admin','member')),
  invited_by      text references principals(id),
  joined_at       timestamptz not null default now(),
  unique (organization_id, principal_id)
);

-- 工作空间归属组织（可选；个人工作空间为 null）
alter table workspaces
  add column if not exists organization_id text references organizations(id) on delete set null;

-- SSO 连接配置（每个组织可配置一个或多个 IdP）
create table if not exists sso_connections (
  id              text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  kind            text not null check (kind in ('saml','oidc')),
  name            text not null,                  -- 人类可读名称，如「公司 Okta」
  -- OIDC
  issuer_url      text,
  client_id       text,
  client_secret   text,                           -- 加密存储，由应用层负责
  -- SAML
  metadata_url    text,
  metadata_xml    text,
  -- 通用
  domains         text[] not null default '{}',  -- 允许的邮箱域
  attribute_map   jsonb not null default '{}'::jsonb,
  enabled         boolean not null default true,
  created_by      text not null references principals(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists idx_sso_connections_org
  on sso_connections (organization_id, enabled);

-- SSO 登录会话记录（用于审计与单点登出）
create table if not exists sso_sessions (
  id              text primary key,
  principal_id    text not null references principals(id) on delete cascade,
  connection_id   text not null references sso_connections(id) on delete cascade,
  external_id     text not null,                  -- IdP 返回的唯一标识
  idp_session_idx text,                           -- SAML SessionIndex
  started_at      timestamptz not null default now(),
  expires_at      timestamptz,
  unique (connection_id, external_id)
);
