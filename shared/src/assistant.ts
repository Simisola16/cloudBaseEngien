/**
 * Trained Database Orbit Infrastructure Assistant knowledge corpus & BM25/synonym
 * retrieval engine. Shared between backend/api (augmented with live DB pricing,
 * provider status, custom admin training docs & optional LLM) and frontend/web
 * (for immediate offline-safe fallback when the API server is not yet started).
 */

export interface AssistantDoc {
  id: string;
  category: string;
  title: string;
  keywords: string[];
  answer: string;
  codeSnippet?: { label: string; language: string; code: string };
  sources: Array<{ title: string; href: string }>;
  followUps: string[];
  isCustom?: boolean;
}

export interface AssistantReply {
  reply: string;
  confidence: number;
  mode: 'trained-rag' | 'trained-rag-llm' | 'trained-local';
  sources: Array<{ title: string; href: string }>;
  suggestedFollowUps: string[];
  codeSnippet?: { label: string; language: string; code: string };
  matchedTopics: string[];
}

export const ASSISTANT_STARTER_PROMPTS = [
  'Compare MongoDB Atlas vs Supabase vs Amazon RDS',
  'Show Database Orbit USD pricing plans and quotas',
  'How do I provision a MongoDB cluster via REST API?',
  'How do I connect my app to a Database Orbit database?',
  'How are backups, snapshots and PITR handled?',
  'How are provider credentials and API keys secured?',
];

export const BUILTIN_TRAINING_DOCS: AssistantDoc[] = [
  {
    id: 'overview-control-plane',
    category: 'Architecture',
    title: 'Database Orbit Control Plane vs External Data Plane',
    keywords: ['database orbit', 'orbit', 'cloudbase', 'what is', 'architecture', 'control plane', 'data plane', 'overview', 'how does it work', 'providers'],
    answer:
      'Database Orbit is a unified multi-provider Database-as-a-Service (DBaaS) and Backend-as-a-Service (BaaS) platform. Database Orbit operates the **Control Plane** (identity, MFA, organizations, RBAC, USD subscriptions, Stripe billing ledger, idempotent BullMQ provisioning, hourly metering, support and audit logs), while your actual database instances and storage buckets run directly on the **External Data Plane** of configured providers: **MongoDB Atlas**, **Supabase**, **Amazon RDS** and **Cloudflare R2**.',
    sources: [
      { title: 'Docs: Introduction', href: '/docs/introduction' },
      { title: 'About Database Orbit', href: '/about' },
    ],
    followUps: ['Compare MongoDB Atlas vs Supabase vs Amazon RDS', 'How does the provisioning state machine work?'],
  },
  {
    id: 'provider-comparison',
    category: 'Providers',
    title: 'Choosing Between MongoDB Atlas, Supabase, Amazon RDS & Cloudflare R2',
    keywords: ['compare', 'comparison', 'difference', 'which provider', 'mongodb', 'supabase', 'rds', 'aws', 'r2', 'choose', 'best'],
    answer:
      'Choose a provider based on your workload and required capabilities:\n\n' +
      '- **MongoDB Atlas (`mongodb-atlas`)**: Document databases (MongoDB replica sets). Supports standalone DB users, password rotation, CIDR IP access lists, SRV connection strings, process telemetry and M10+ cloud snapshots.\n' +
      '- **Supabase (`supabase`)**: Full PostgreSQL + Backend platform projects (managed Postgres, connection pooler, Auth, Realtime and REST API). Backups are platform-managed.\n' +
      '- **Amazon RDS (`aws-rds`)**: Standalone encrypted PostgreSQL or MySQL instances inside private VPCs with IAM role support, CloudWatch metrics, manual DB snapshots and Point-in-Time Recovery (PITR).\n' +
      '- **Cloudflare R2 (`cloudflare-r2`)**: S3-compatible object storage with organization-prefixed buckets and short-lived presigned PUT/GET URLs (max 1 hour).',
    sources: [
      { title: 'Product Catalogue', href: '/products' },
      { title: 'Provider Capability Matrix', href: '/resources' },
    ],
    followUps: ['How do I provision a MongoDB cluster via REST API?', 'Show Database Orbit USD pricing plans and quotas'],
  },
  {
    id: 'mongodb-atlas',
    category: 'Providers',
    title: 'Database Orbit MongoDB (MongoDB Atlas Integration)',
    keywords: ['mongo', 'mongodb', 'atlas', 'cluster', 'replicaset', 'srv', 'cidr', 'm10', 'm20', 'm30', 'nosql', 'document'],
    answer:
      'Database Orbit integrates with the official **MongoDB Atlas Administration API v2** using OAuth 2.0 Service Account authentication stored encrypted with AES-256-GCM. Each Database Orbit organization maps to an isolated Atlas Project (`/groups`).\n\nSupported operations include replica set provisioning, tier resizing, scoped database user creation and password rotation, CIDR network access rules, SRV connection retrieval, process metrics and on-demand cloud snapshots on dedicated tiers (`M10+`). Shared tiers reject manual snapshot calls honestly with `409 CAPABILITY_UNSUPPORTED`.',
    codeSnippet: {
      label: 'Provision MongoDB Atlas Cluster (cURL)',
      language: 'bash',
      code: `curl -X POST https://api.databaseorbit.example/v1/databases \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: $CLOUDBASE_API_KEY" \\
  -H "Idempotency-Key: deploy-orders-01" \\
  -d '{"provider":"mongodb-atlas","engine":"MONGODB","name":"orders-prod","region":"us-east","plan":"growth"}'`,
    },
    sources: [
      { title: 'Database Orbit MongoDB Product', href: '/products/mongodb' },
      { title: 'Docs: MongoDB Integration', href: '/docs/mongodb-integration' },
    ],
    followUps: ['How do I connect my app to a Database Orbit database?', 'How are backups, snapshots and PITR handled?'],
  },
  {
    id: 'supabase-postgres',
    category: 'Providers',
    title: 'Database Orbit PostgreSQL & Backend (Supabase Integration)',
    keywords: ['supabase', 'postgres', 'postgresql', 'backend', 'realtime', 'pooler', 'anon', 'service_role', 'project'],
    answer:
      'Database Orbit provisions **Supabase** resources through the official **Supabase Management API v1** (`/v1/projects`). Database Orbit explicitly models Supabase as a **platform-managed project** (PostgreSQL + Pooler + Auth + Realtime + Storage + REST API) rather than a bare database instance.\n\n`GET /v1/databases/:id/connection` returns the direct PostgreSQL URI (without password), pooler host, REST API URL and public `anon` key. Privileged `service_role` keys require `databases:write` and `?includePrivileged=true`.',
    codeSnippet: {
      label: 'Provision Supabase PostgreSQL Project',
      language: 'typescript',
      code: `const res = await fetch("https://api.databaseorbit.example/v1/databases", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-API-Key": process.env.CLOUDBASE_API_KEY!,
    "Idempotency-Key": "pg-core-01",
  },
  body: JSON.stringify({
    provider: "supabase",
    engine: "POSTGRESQL",
    name: "core-postgres",
    region: "us-east",
    plan: "growth",
  }),
});`,
    },
    sources: [
      { title: 'Database Orbit PostgreSQL', href: '/products/postgresql' },
      { title: 'Docs: PostgreSQL Integration', href: '/docs/postgresql-integration' },
    ],
    followUps: ['Compare MongoDB Atlas vs Supabase vs Amazon RDS', 'How do I connect my app to a Database Orbit database?'],
  },
  {
    id: 'aws-rds',
    category: 'Providers',
    title: 'Amazon RDS Integration (PostgreSQL & MySQL)',
    keywords: ['aws', 'rds', 'amazon', 'mysql', 'iam', 'vpc', 'cloudwatch', 'pitr', 'snapshot', 'sql'],
    answer:
      'The **Amazon RDS** adapter uses official AWS SDK v3 (`@aws-sdk/client-rds` and `@aws-sdk/client-cloudwatch`). It supports both **PostgreSQL** and **MySQL**, authenticates via IAM role chain or restricted static credentials, encrypts storage at rest by default, keeps instances private inside configured VPC security groups, supports manual DB snapshots and Point-in-Time Recovery (PITR), and automatically takes a final snapshot when deleting an instance.',
    sources: [
      { title: 'Database Orbit Managed Databases', href: '/products/database' },
      { title: 'Provider Capability Matrix', href: '/resources' },
    ],
    followUps: ['How are backups, snapshots and PITR handled?', 'How are provider credentials and API keys secured?'],
  },
  {
    id: 'cloudflare-r2',
    category: 'Storage',
    title: 'Database Orbit Object Storage (Cloudflare R2)',
    keywords: ['storage', 'r2', 'cloudflare', 'bucket', 'buckets', 's3', 'upload', 'download', 'presigned', 'files', 'object'],
    answer:
      'Database Orbit Object Storage is backed by **Cloudflare R2** using the S3-compatible AWS SDK v3 and presigner. Every bucket is prefixed with your organization ID for strict tenant isolation.\n\nClients never receive raw R2 credentials—instead, request time-limited **presigned PUT upload** or **GET download URLs** (capped at 1 hour) via `POST /v1/storage/buckets/:id/upload-url` and `POST /v1/storage/buckets/:id/download-url`.',
    codeSnippet: {
      label: 'Generate Presigned Upload URL',
      language: 'javascript',
      code: `const res = await fetch("https://api.databaseorbit.example/v1/storage/buckets/BUCKET_ID/upload-url", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-API-Key": process.env.CLOUDBASE_API_KEY },
  body: JSON.stringify({ key: "uploads/invoice.pdf", contentType: "application/pdf" }),
});
const { data } = await res.json(); // PUT file directly to data.url`,
    },
    sources: [
      { title: 'Database Orbit Storage', href: '/products/storage' },
      { title: 'Docs: Storage Integration', href: '/docs/storage-integration' },
    ],
    followUps: ['Show Database Orbit USD pricing plans and quotas', 'How do I generate scoped API keys?'],
  },
  {
    id: 'pricing-usd',
    category: 'Pricing & Billing',
    title: 'Database Orbit USD Pricing Plans & Entitlements',
    keywords: ['price', 'pricing', 'cost', 'plan', 'plans', 'starter', 'growth', 'professional', 'business', 'enterprise', 'usd', 'monthly', 'annual', 'discount', 'overage', 'how much'],
    answer:
      'All Database Orbit retail plans are priced in **USD** and are editable live by administrators:\n\n' +
      '- **Starter — $29/mo**: 1 database instance, 10 GB storage, 100 GB transfer, daily backups where supported, basic monitoring.\n' +
      '- **Growth — $99/mo**: Up to 3 instances, 50 GB storage, 500 GB transfer, automated backups, advanced monitoring, team collaboration.\n' +
      '- **Professional — $249/mo**: Up to 10 instances, 200 GB storage, 2 TB transfer, high availability options, advanced analytics.\n' +
      '- **Business — $599/mo**: Up to 25 instances, 500 GB storage, 5 TB transfer, dedicated support channel, enhanced backup policies.\n' +
      '- **Enterprise — Custom**: Custom resource allocations, dedicated infrastructure options and custom service agreements.\n\nAnnual billing applies a configurable discount (default 17%). Use the **Interactive USD Workload Estimator** on `/pricing` to model instances, storage and transfer.',
    sources: [
      { title: 'Pricing & USD Estimator', href: '/pricing' },
      { title: 'Contact Sales (Enterprise)', href: '/contact-sales' },
    ],
    followUps: ['How does USD billing, card checkout, and PDF invoicing work?', 'How does usage metering avoid double charging?'],
  },
  {
    id: 'usd-billing',
    category: 'Pricing & Billing',
    title: 'USD Billing, Embedded Card Checkout & PDF Invoices',
    keywords: ['billing', 'payment', 'payments', 'card', 'credit', 'debit', 'checkout', 'invoice', 'invoices', 'pdf', 'receipt', 'email', 'webhook', 'webhooks', 'refund', 'cancel', 'ledger', 'subscription', 'usd'],
    answer:
      'Database Orbit bills all plans in **USD** using an embedded PCI-DSS compliant card form directly inside `/dashboard/billing`. Database Orbit never sees or stores raw card numbers.\n\nEvery charge is verified server-side, recorded in an immutable internal **Billing Ledger**, and immediately generates a downloadable **PDF invoice** accessible from `/dashboard/invoices` and emailed automatically to your organization billing email.',
    sources: [
      { title: 'Docs: Webhooks', href: '/docs/webhooks' },
      { title: 'Billing Console', href: '/dashboard/billing' },
    ],
    followUps: ['Show Database Orbit USD pricing plans and quotas', 'How does usage metering avoid double charging?'],
  },
  {
    id: 'usage-metering',
    category: 'Operations',
    title: 'Usage Metering, Budgets & Reconciliation',
    keywords: ['usage', 'meter', 'metering', 'budget', 'alert', 'estimated', 'finalized', 'double charge', 'reconcile', 'margin'],
    answer:
      'Database Orbit’s metering worker runs hourly with deterministic idempotency keys (`meter:<org>:<resource>:<type>:<hour>`) so retries never double-charge.\n\nEstimated mid-period usage is always displayed separately from finalized invoice charges. Organizations can configure a monthly USD budget and alert threshold (e.g., 80%) in `/dashboard/usage` or via `PUT /v1/usage/budget`.',
    sources: [
      { title: 'Docs: Usage & Billing', href: '/docs/usage-and-billing' },
      { title: 'Usage Dashboard', href: '/dashboard/usage' },
    ],
    followUps: ['Show Database Orbit USD pricing plans and quotas', 'How does Stripe billing and webhook verification work?'],
  },
  {
    id: 'connect-database',
    category: 'Operations',
    title: 'Connecting Your Application to a Database Orbit Managed Databases',
    keywords: ['connect', 'connection', 'uri', 'string', 'driver', 'node', 'python', 'mongosh', 'psql', 'compass', 'password', 'user', 'rotate', 'credentials'],
    answer:
      'To connect securely (following the guided 3-step Connect workflow in `/dashboard/databases`):\n\n' +
      '1. **Database User**: Create a least-privilege database user (`POST /v1/databases/:id/users`) or rotate credentials (`POST /v1/databases/:id/credentials/rotate`). Passwords are shown once only.\n' +
      '2. **Network Access**: Add your application CIDR block (`PUT /v1/databases/:id/network-access`) for Atlas, or configure VPC security groups for RDS.\n' +
      '3. **Driver URI**: Fetch the credential-free endpoint from `GET /v1/databases/:id/connection`, inject the password from your secret manager, and connect via Node.js, Python, PHP, `mongosh`, or `psql`.',
    codeSnippet: {
      label: 'Connect with Node.js (MongoDB / Postgres)',
      language: 'javascript',
      code: `// Fetch connection metadata via Database Orbit API
const { data } = await fetch("https://api.databaseorbit.example/v1/databases/DB_ID/connection", {
  headers: { "X-API-Key": process.env.CLOUDBASE_API_KEY }
}).then(r => r.json());
// Combine data.host / data.uri with your secret-managed DB password`,
    },
    sources: [
      { title: 'Docs: Connection Management', href: '/docs/connection-management' },
      { title: 'Databases Console', href: '/dashboard/databases' },
    ],
    followUps: ['How do I provision a MongoDB cluster via REST API?', 'How are provider credentials and API keys secured?'],
  },
  {
    id: 'provisioning-engine',
    category: 'Operations',
    title: 'Provisioning Engine, BullMQ & State Machine',
    keywords: ['provision', 'provisioning', 'deploy', 'deployment', 'job', 'bullmq', 'redis', 'queue', 'idempotency', 'state', 'pending', 'queued', 'active', 'reconcile'],
    answer:
      'Database provisioning is asynchronous and idempotent:\n\n' +
      '1. `POST /v1/databases` validates account status, active subscription, plan instance limits, provider readiness and region.\n' +
      '2. Creates a `DeploymentJob` keyed by `(organizationId, Idempotency-Key)` and returns `202 Accepted` with status `QUEUED`.\n' +
      '3. The BullMQ worker (`backend/worker`) locks the job, calls the external provider adapter, and **polls the provider until readiness is confirmed** before marking the deployment `ACTIVE`.\n' +
      '4. A reconciliation worker periodically compares Database Orbit records against live external providers to catch drift.',
    sources: [
      { title: 'Docs: Database Provisioning', href: '/docs/database-provisioning' },
      { title: 'Monitoring Console', href: '/dashboard/monitoring' },
    ],
    followUps: ['Why did provisioning return 409 PROVIDER_UNCONFIGURED?', 'How do I provision a MongoDB cluster via REST API?'],
  },
  {
    id: 'backups-dr',
    category: 'Operations',
    title: 'Backups, Snapshots, Restores & PITR Responsibility',
    keywords: ['backup', 'backups', 'restore', 'recovery', 'pitr', 'point in time', 'snapshot', 'retention', 'disaster'],
    answer:
      'Database Orbit coordinates backup triggers, retention policies and `BackupRestore` audit history, while physical snapshot storage and restoration execute on the external provider:\n\n' +
      '- **MongoDB Atlas**: On-demand cloud snapshots & restores supported on dedicated tiers (`M10+`).\n' +
      '- **Amazon RDS**: Manual DB snapshots, automated backups, Point-in-Time Recovery (PITR), restore-to-new-instance and final snapshot on delete.\n' +
      '- **Supabase**: Backups are provider-managed; Database Orbit surfaces backup listings honestly without faking unsupported triggers.\n\nDatabase Orbit never marks a backup `COMPLETED` until the provider confirms completion, and restores require typing the deployment name (`confirmName`).',
    sources: [
      { title: 'Backups Console', href: '/dashboard/backups' },
      { title: 'Developer Resources', href: '/resources' },
    ],
    followUps: ['Compare MongoDB Atlas vs Supabase vs Amazon RDS', 'How does the provisioning state machine work?'],
  },
  {
    id: 'security-rbac-mfa',
    category: 'Security',
    title: 'Security, AES-256-GCM Encryption, MFA, RBAC & Scoped API Keys',
    keywords: ['security', 'secure', 'encryption', 'aes', 'mfa', 'totp', 'rbac', 'role', 'roles', 'permission', 'permissions', 'api key', 'api keys', 'secret', 'secrets', 'tenant', 'isolation'],
    answer:
      'Database Orbit enforces defense-in-depth across every request:\n\n' +
      '- **Secret Encryption**: Provider credentials, MFA secrets and initial DB passwords are encrypted at rest with **AES-256-GCM** (`SecretCipher`) using unique 12-byte IVs and authenticated tags.\n' +
      '- **8-Role RBAC & Tenant Isolation**: `CUSTOMER`, `ORGANIZATION_OWNER`, `ORGANIZATION_ADMIN`, `DEVELOPER`, `BILLING_MANAGER`, `SUPPORT_AGENT`, `PLATFORM_ADMIN` and `SUPER_ADMIN`. Writing provider credentials requires `SUPER_ADMIN`.\n' +
      '- **TOTP MFA & Rotating Sessions**: `otplib` QR setup + 8 single-use recovery codes + rotating SHA-256 refresh tokens.\n' +
      '- **Scoped API Keys**: `cb_live_...` keys store only a SHA-256 hash, display the raw secret once at creation, enforce explicit permission scopes and bind strictly to one organization.',
    sources: [
      { title: 'Docs: Authentication', href: '/docs/authentication' },
      { title: 'Docs: API Keys', href: '/docs/api-keys' },
      { title: 'Account Security Settings', href: '/dashboard/settings' },
    ],
    followUps: ['How do I generate scoped API keys?', 'Why did provisioning return 409 PROVIDER_UNCONFIGURED?'],
  },
  {
    id: 'error-troubleshooting',
    category: 'Troubleshooting',
    title: 'Troubleshooting Common API Error Codes',
    keywords: ['error', 'errors', '400', '401', '402', '403', '409', '429', 'unconfigured', 'awaiting credentials', 'limit', 'quota', 'failed', 'fix', 'troubleshoot'],
    answer:
      'Every error response includes `{ error: { code, message }, meta: { requestId } }`:\n\n' +
      '- **`402 PAYMENT_REQUIRED` / `PLAN_LIMIT_REACHED`**: Activate a subscription in `/dashboard/billing` or upgrade your plan to increase instance limits.\n' +
      '- **`403 FORBIDDEN`**: Your role or API key scopes lack the required permission, or you attempted cross-organization access.\n' +
      '- **`409 PROVIDER_UNCONFIGURED`**: The selected provider is awaiting credentials from a `SUPER_ADMIN` at `/admin/provider-credentials` (or in `.env`).\n' +
      '- **`409 CAPABILITY_UNSUPPORTED`**: The selected provider/tier does not support the requested feature (e.g. manual snapshots on Supabase or shared Atlas tiers).\n' +
      '- **`429 RATE_LIMITED`**: Back off exponentially and retry with the same `Idempotency-Key`.',
    sources: [
      { title: 'Docs: Error Handling', href: '/docs/error-handling' },
      { title: 'System Status', href: '/status' },
    ],
    followUps: ['How do I configure provider credentials as an admin?', 'How do I open a support ticket?'],
  },
  {
    id: 'admin-and-training',
    category: 'Administration',
    title: 'Administrator Console, Provider Setup & AI Assistant Training',
    keywords: ['admin', 'administrator', 'super admin', 'configure provider', 'credentials', 'train', 'training', 'teach', 'knowledge', 'chatbot', 'assistant'],
    answer:
      'Authorized staff (`PLATFORM_ADMIN` and `SUPER_ADMIN`) access the separated **Administrator Console** at `/admin`:\n\n' +
      '- **Provider Credentials (`/admin/provider-credentials`)**: Super-Admin write-only encrypted credential vault for Atlas, Supabase, RDS and R2.\n' +
      '- **Provider Management (`/admin/providers`)**: Run live `Test Connection` checks, enable/disable providers and manage capacity.\n' +
      '- **Pricing (`/admin/pricing`)**: Edit USD prices, annual discounts and entitlements live.\n' +
      '- **AI Assistant Training (`/admin/assistant`)**: Inspect the trained knowledge corpus, add custom Q&A runbooks or company policies persisted in PostgreSQL, and test answers immediately.',
    sources: [
      { title: 'Admin Console', href: '/admin' },
      { title: 'AI Assistant Training', href: '/admin/assistant' },
    ],
    followUps: ['How are provider credentials and API keys secured?', 'How do I deploy Database Orbit with Docker?'],
  },
  {
    id: 'deployment-folder-structure',
    category: 'Deployment',
    title: 'Repository Structure (`frontend/` & `backend/`) & Docker Deployment',
    keywords: ['docker', 'deploy', 'deployment', 'folder', 'structure', 'frontend', 'backend', 'run', 'local', 'migrate', 'seed', 'env'],
    answer:
      'Database Orbit is cleanly organized into:\n\n' +
      '- **`frontend/`**: `frontend/web` (Next.js 15 App Router) and `frontend/ui` (shared design system).\n' +
      '- **`backend/`**: `backend/api` (NestJS 11 REST API + Trained AI Assistant), `backend/worker` (BullMQ workers), `backend/database` (Prisma 6 + SQL migrations), `backend/providers`, `backend/billing`, `backend/auth`, `backend/security` and `backend/config`.\n' +
      '- **`packages/shared/`**: Cross-stack types, enums and formatters.\n\nRun locally with `npm run db:migrate:deploy`, `npm run db:seed`, and start `api`, `worker`, and `web`—or run `docker compose up --build`.',
    sources: [
      { title: 'Docs: Getting Started', href: '/docs/getting-started' },
      { title: 'System Status', href: '/status' },
    ],
    followUps: ['Show Database Orbit USD pricing plans and quotas', 'How do I provision a MongoDB cluster via REST API?'],
  },
];

const SYNONYMS: Record<string, string[]> = {
  mongo: ['mongodb', 'atlas', 'cluster', 'nosql'],
  mongodb: ['mongo', 'atlas', 'cluster'],
  pg: ['postgres', 'postgresql', 'supabase', 'rds'],
  postgres: ['postgresql', 'supabase', 'rds'],
  price: ['pricing', 'cost', 'usd', 'plan', 'plans'],
  cost: ['pricing', 'price', 'usd', 'billing', 'overage'],
  file: ['files', 'storage', 'r2', 'bucket', 'upload'],
  s3: ['r2', 'storage', 'cloudflare', 'bucket', 'presigned'],
  deploy: ['provision', 'provisioning', 'create', 'launch'],
  auth: ['authentication', 'login', 'mfa', 'rbac', 'key', 'security'],
  chat: ['assistant', 'train', 'training', 'knowledge'],
  help: ['troubleshoot', 'error', 'support', 'guide'],
};

function tokenize(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  const expanded = new Set<string>(raw);
  for (const word of raw) {
    const syns = SYNONYMS[word];
    if (syns) for (const s of syns) expanded.add(s);
  }
  return [...expanded];
}

export function queryTrainedKnowledge(
  query: string,
  extraDocs: AssistantDoc[] = [],
  liveContextNote?: string,
): AssistantReply {
  const allDocs = [...extraDocs, ...BUILTIN_TRAINING_DOCS];
  const tokens = tokenize(query);
  const normalizedQuery = query.toLowerCase().trim();

  if (!normalizedQuery || /^(hi|hello|hey|yo|good morning|good afternoon|good evening)\b/.test(normalizedQuery)) {
    return {
      reply:
        'Hello! I am the **Database Orbit Infrastructure Assistant**, trained on Database Orbit’s multi-provider architecture, MongoDB Atlas, Supabase, Amazon RDS, Cloudflare R2, USD pricing, REST API, RBAC security and deployment workflows.\n\nAsk me anything about provisioning, connecting your application, pricing, or troubleshooting.',
      confidence: 1,
      mode: 'trained-local',
      sources: [
        { title: 'Documentation Portal', href: '/docs' },
        { title: 'Pricing & USD Estimator', href: '/pricing' },
      ],
      suggestedFollowUps: ASSISTANT_STARTER_PROMPTS.slice(0, 3),
      matchedTopics: ['Welcome'],
    };
  }

  const scored = allDocs
    .map((doc) => {
      let score = 0;
      const titleLower = doc.title.toLowerCase();
      const bodyLower = doc.answer.toLowerCase();
      const kwSet = doc.keywords.map((k) => k.toLowerCase());

      if (normalizedQuery.includes(titleLower) || titleLower.includes(normalizedQuery)) score += 12;

      for (const kw of kwSet) {
        if (normalizedQuery.includes(kw)) score += kw.includes(' ') ? 7 : 4.5;
      }
      for (const tok of tokens) {
        if (kwSet.some((k) => k === tok)) score += 3.2;
        else if (kwSet.some((k) => k.includes(tok))) score += 1.6;
        if (titleLower.includes(tok)) score += 2.2;
        if (bodyLower.includes(tok)) score += 0.7;
      }
      if (doc.isCustom && score > 0) score += 2.5; // prioritize admin-trained org knowledge
      return { doc, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0 || scored[0].score < 2.2) {
    return {
      reply:
        'I did not find an exact match in my current Database Orbit training corpus for that question. You can explore our full documentation, check USD pricing, or administrators can train me on custom runbooks in `/admin/assistant`.',
      confidence: 0.2,
      mode: 'trained-local',
      sources: [
        { title: 'Documentation Portal', href: '/docs' },
        { title: 'API Reference', href: '/docs/api-reference' },
        { title: 'Contact Sales', href: '/contact-sales' },
      ],
      suggestedFollowUps: ASSISTANT_STARTER_PROMPTS.slice(0, 3),
      matchedTopics: [],
    };
  }

  const top = scored[0].doc;
  const second = scored[1] && scored[1].score >= scored[0].score * 0.55 ? scored[1].doc : null;
  const confidence = Math.min(0.99, Math.round((scored[0].score / (scored[0].score + 6)) * 100) / 100);

  let reply = `**${top.title}**\n\n${top.answer}`;
  if (second) {
    reply += `\n\n---\n**Related — ${second.title}**\n${second.answer.split('\n\n')[0]}`;
  }
  if (liveContextNote) {
    reply += `\n\n${liveContextNote}`;
  }

  const sourceMap = new Map<string, { title: string; href: string }>();
  for (const s of [...top.sources, ...(second?.sources ?? [])]) {
    sourceMap.set(s.href, s);
  }

  return {
    reply,
    confidence,
    mode: 'trained-local',
    sources: [...sourceMap.values()].slice(0, 4),
    suggestedFollowUps: top.followUps.length ? top.followUps : ASSISTANT_STARTER_PROMPTS.slice(0, 2),
    codeSnippet: top.codeSnippet ?? second?.codeSnippet,
    matchedTopics: [top.title, ...(second ? [second.title] : [])],
  };
}
