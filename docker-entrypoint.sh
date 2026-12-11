#!/bin/sh
set -e

echo "[cloudbase-api] Running Prisma database migrations..."
npx prisma migrate deploy --schema database/prisma/schema.prisma

echo "[cloudbase-api] Running idempotent platform seed..."
npm run db:seed

echo "[cloudbase-api] Starting Cloudbase Control Plane API on port ${PORT:-4000}..."
exec node api/dist/main.js
