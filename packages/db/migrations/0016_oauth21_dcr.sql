-- M3 OAuth 2.1 + DCR（动态客户端注册）与 MCP「安装即授权」（docs/02-architecture.md §6.1）
--
-- 设计原则：
-- 1. 支持 RFC 7591 DCR 动态注册与 CIMD（HTTPS URL client_id）客户端。
-- 2. 强制 PKCE S256 与 RFC 8707 resource（绑定为 token 的 aud），禁止 token passthrough。
-- 3. 签发的短时效 access_token（15min）落地为 credentials(kind='oauth')，使审计链 changes.credential_id 完整溯源；
--    oauth_tokens 保存关联的客户端、resource(aud)、scope 与可轮换的 refresh_token_hash。

create table if not exists oauth_clients (
  client_id                   text primary key,
  client_secret_hash          text,
  client_name                 text not null,
  client_uri                  text,
  redirect_uris               jsonb not null default '[]'::jsonb,
  grant_types                 jsonb not null default '["authorization_code","refresh_token"]'::jsonb,
  response_types              jsonb not null default '["code"]'::jsonb,
  token_endpoint_auth_method  text not null default 'none',
  registration_kind           text not null default 'dcr' check (registration_kind in ('dcr', 'cimd', 'static')),
  software_id                 text,
  created_at                  timestamptz not null default now()
);

create table if not exists oauth_authorization_codes (
  code_hash              text primary key,
  client_id              text not null references oauth_clients(client_id) on delete cascade,
  workspace_id           text not null references workspaces(id) on delete cascade,
  principal_id           text not null references principals(id) on delete cascade,
  authorized_by          text not null references principals(id),
  redirect_uri           text not null,
  resource               text not null,
  scope                  text not null default 'mcp:tools',
  code_challenge         text not null,
  code_challenge_method  text not null check (code_challenge_method = 'S256'),
  expires_at             timestamptz not null,
  consumed_at            timestamptz,
  issued_credential_id   text references credentials(id) on delete set null,
  created_at             timestamptz not null default now()
);

create index if not exists oauth_auth_codes_expires_idx
  on oauth_authorization_codes(expires_at);

create table if not exists oauth_tokens (
  credential_id       text primary key references credentials(id) on delete cascade,
  client_id           text not null references oauth_clients(client_id) on delete cascade,
  workspace_id        text not null references workspaces(id) on delete cascade,
  principal_id        text not null references principals(id) on delete cascade,
  authorized_by       text not null references principals(id),
  resource            text not null,
  scope               text not null default 'mcp:tools',
  refresh_token_hash  text unique,
  refresh_expires_at  timestamptz,
  revoked_at          timestamptz,
  created_at          timestamptz not null default now()
);

create index if not exists oauth_tokens_principal_idx
  on oauth_tokens(principal_id, created_at desc);
