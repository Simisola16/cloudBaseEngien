#!/bin/sh
set -e

export PRISMA_HIDE_UPDATE_MESSAGE=1
export CHECKPOINT_DISABLE=1

echo "[database-orbit-api] Running Prisma database migrations..."
if [ -x ./node_modules/.bin/prisma ]; then
  timeout 45 ./node_modules/.bin/prisma migrate deploy --schema database/prisma/schema.prisma || echo "[database-orbit-api] Migration step finished with warning; continuing boot..."
else
  timeout 45 npx --no-install prisma migrate deploy --schema database/prisma/schema.prisma || echo "[database-orbit-api] Migration step finished with warning; continuing boot..."
fi

# Run idempotent seed asynchronously so HTTP port binds immediately for Render health/port scans
(
  echo "[database-orbit-api] Running background idempotent platform seed..."
  if [ -x ./node_modules/.bin/tsx ]; then
    timeout 60 ./node_modules/.bin/tsx database/prisma/seed.ts || echo "[database-orbit-api] Background seed warning (non-fatal)."
  else
    timeout 60 npm run db:seed || echo "[database-orbit-api] Background seed warning (non-fatal)."
  fi
) &

echo "[database-orbit-api] Starting Database Orbit Control Plane API on 0.0.0.0:${PORT:-4000}..."
exec node api/dist/main.js
