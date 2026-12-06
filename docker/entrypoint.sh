#!/bin/sh
set -e

if [ "${SYNO_AUTO_MIGRATE:-true}" != "false" ]; then
  pnpm migrate
fi

exec node --import tsx apps/server/src/main.ts
