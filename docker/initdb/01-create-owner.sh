#!/bin/bash
set -e

# 应用连接用 syno_owner / syno_core，与 .env 中的 DATABASE_URL 对齐。
# docker-compose 的 POSTGRES_USER 只建了 syno/syno，这里补齐另一个主体。
# 密码从 SYNO_OWNER_PASSWORD 取（compose 里传进来），不写死在脚本里。
: "${SYNO_OWNER_PASSWORD:?需要 SYNO_OWNER_PASSWORD（见 docker-compose.yml）}"

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" \
  -v owner_password="$SYNO_OWNER_PASSWORD" <<'EOSQL'
  CREATE USER syno_owner WITH PASSWORD :'owner_password' CREATEDB;
  CREATE DATABASE syno_core OWNER syno_owner;
  GRANT ALL PRIVILEGES ON DATABASE syno_core TO syno_owner;
EOSQL
