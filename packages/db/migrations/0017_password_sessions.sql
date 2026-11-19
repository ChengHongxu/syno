-- M0/M5 人类邮箱密码（Argon2id）与 HttpOnly Session Cookie 会话表
create unique index if not exists principals_ws_email_uniq
  on principals (workspace_id, lower(email))
  where email is not null;

create table if not exists human_sessions (
  id                 text primary key,
  credential_id      text not null references credentials(id) on delete cascade,
  principal_id       text not null references principals(id) on delete cascade,
  session_token_hash text not null unique,
  user_agent         text,
  ip_addr            text,
  expires_at         timestamptz not null,
  revoked_at         timestamptz,
  created_at         timestamptz not null default now()
);

create index if not exists human_sessions_principal_idx
  on human_sessions (principal_id, created_at desc);
