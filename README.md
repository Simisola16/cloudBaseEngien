# CloudBase Engine (`cloudBaseEngien`)

Control Plane REST API (`/v1`), BullMQ Background Worker, Prisma PostgreSQL Schema, Multi-Provider Adapters (MongoDB Atlas, Supabase, Amazon RDS, Cloudflare R2), Real-Time Client Location Telemetry (SSE), Trained AI Assistant, and PayPal USD Billing.

## Deploy to Render (Blueprint)
This repository includes a production `Dockerfile` and `render.yaml` Blueprint that provisions:
- **PostgreSQL (`cloudbase-db`)**
- **Key Value / Redis (`cloudbase-redis`)**
- **NestJS Control Plane API (`cloudbase-api`)** — automatically runs Prisma migrations and idempotent platform seeding on startup, and exposes `/health` and Swagger OpenAPI at `/docs`.

## Required Production Environment Variables
- `DATABASE_URL` (auto-linked from Render Postgres)
- `REDIS_URL` (auto-linked from Render Key Value)
- `AUTH_SECRET` (>= 32 random chars)
- `ENCRYPTION_MASTER_KEY` (>= 32 random chars)
- `API_PUBLIC_URL` (your Render URL, e.g. `https://cloudbase-api.onrender.com`)
- `WEB_PUBLIC_URL` (your Vercel URL, e.g. `https://your-app.vercel.app`)
- `CORS_ORIGIN` (your Vercel URL)
- `PAYMENT_PROVIDER=paypal`
- `PAYPAL_MODE` (`sandbox` or `live`), `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`
- `SEED_SUPER_ADMIN_EMAIL`, `SEED_SUPER_ADMIN_PASSWORD` (used only on first empty DB bootstrap to create the initial Super Admin)
