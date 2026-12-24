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
  'Which database engines does Database Orbit support?',
  'Show Database Orbit USD pricing plans and quotas',
  'How do I deploy a PostgreSQL database via REST API?',
  'How do I connect my app to a Database Orbit database?',
  'How are backups and restores handled?',
  'How are database credentials and API keys secured?',
];

export const BUILTIN_TRAINING_DOCS: AssistantDoc[] = [
  {
    id: 'overview-control-plane',
    category: 'Architecture',
    title: 'Database Orbit Cloud Platform Overview',
    keywords: ['database orbit', 'orbit', 'cloudbase', 'what is', 'architecture', 'control plane', 'data plane', 'overview', 'how does it work', 'engines'],
    answer:
      'Database Orbit is a fully managed Database-as-a-Service (DBaaS) platform powered by **Database Orbit Cloud**. Launch isolated **PostgreSQL 16**, **MySQL 8.0**, and **MongoDB 7** database instances in seconds with dedicated persistent storage, per-tier CPU & RAM allocations, live resource telemetry, compressed backups/restores, scoped API keys, RBAC workspaces, MFA security, and transparent USD billing.',
    sources: [
      { title: 'Docs: Introduction', href: '/docs/introduction' },
      { title: 'About Database Orbit', href: '/about' },
    ],
    followUps: ['Which database engines does Database Orbit support?', 'Show Database Orbit USD pricing plans and quotas'],
  },
  {
    id: 'supported-engines',
    category: 'Engines',
    title: 'Supported Database Engines (PostgreSQL, MySQL & MongoDB)',
    keywords: ['compare', 'comparison', 'difference', 'which engine', 'which database', 'mongodb', 'postgres', 'postgresql', 'mysql', 'choose', 'best', 'orbit-cloud'],
    answer:
      'Choose the database engine that best fits your application on **Database Orbit Cloud (`orbit-cloud`)**:\n\n' +
      '- **PostgreSQL 16 (`POSTGRESQL`)**: Relational SQL database ideal for SaaS apps, analytics, JSONB workloads, and transactional integrity. Includes user management, password rotation, live telemetry, and compressed `pg_dump` backups.\n' +
      '- **MySQL 8.0 (`MYSQL`)**: High-performance relational database for web applications, e-commerce, and CMS workloads. Includes dedicated ports, live telemetry, and `mysqldump` backups.\n' +
      '- **MongoDB 7 (`MONGODB`)**: Flexible NoSQL document database for rapid iteration, catalogs, and event data. Includes database users, live telemetry, and compressed `mongodump` archives.',
    sources: [
      { title: 'Product Catalogue', href: '/products' },
      { title: 'Developer Resources', href: '/resources' },
    ],
    followUps: ['How do I deploy a PostgreSQL database via REST API?', 'Show Database Orbit USD pricing plans and quotas'],
  },
  {
    id: 'mongodb-engine',
    category: 'Engines',
    title: 'Database Orbit Managed MongoDB 7',
    keywords: ['mongo', 'mongodb', 'cluster', 'nosql', 'document', 'mongosh'],
    answer:
      'Database Orbit provisions isolated **MongoDB 7** instances on Database Orbit Cloud with dedicated persistent volumes, CPU/RAM quotas, and per-instance ports.\n\nSupported operations include deployment creation, compute resizing, database user management and password rotation, live resource metrics, and on-demand compressed `mongodump` backups and in-place restores.',
    codeSnippet: {
      label: 'Provision MongoDB 7 Deployment (cURL)',
      language: 'bash',
      code: `curl -X POST https://api.databaseorbit.com/v1/databases \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: $DATABASEORBIT_API_KEY" \\
  -H "Idempotency-Key: deploy-orders-01" \\
  -d '{"provider":"orbit-cloud","engine":"MONGODB","name":"orders-prod","region":"us-central","plan":"growth"}'`,
    },
    sources: [
      { title: 'Database Orbit MongoDB', href: '/products/mongodb' },
      { title: 'Docs: MongoDB Guide', href: '/docs/mongodb-integration' },
    ],
    followUps: ['How do I connect my app to a Database Orbit database?', 'How are backups and restores handled?'],
  },
  {
    id: 'postgresql-mysql-engine',
    category: 'Engines',
    title: 'Database Orbit Managed PostgreSQL 16 & MySQL 8.0',
    keywords: ['postgres', 'postgresql', 'mysql', 'sql', 'relational', 'psql'],
    answer:
      'Database Orbit provisions dedicated **PostgreSQL 16** and **MySQL 8.0** instances on Database Orbit Cloud with isolated persistent storage volumes, automatic port allocation, and readiness verification before marking instances `ACTIVE`.\n\nCreate additional database users, rotate passwords, monitor live CPU/RAM/disk usage, and trigger compressed snapshots directly from the console or REST API.',
    codeSnippet: {
      label: 'Provision PostgreSQL 16 Deployment',
      language: 'typescript',
      code: `const res = await fetch("https://api.databaseorbit.com/v1/databases", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-API-Key": process.env.DATABASEORBIT_API_KEY!,
    "Idempotency-Key": "pg-core-01",
  },
  body: JSON.stringify({
    provider: "orbit-cloud",
    engine: "POSTGRESQL",
    name: "core-postgres",
    region: "us-central",
    plan: "growth",
  }),
});`,
    },
    sources: [
      { title: 'Database Orbit PostgreSQL', href: '/products/postgresql' },
      { title: 'Docs: PostgreSQL Guide', href: '/docs/postgresql-integration' },
    ],
    followUps: ['Which database engines does Database Orbit support?', 'How do I connect my app to a Database Orbit database?'],
  },
  {
    id: 'pricing-usd',
    category: 'Pricing & Billing',
    title: 'Database Orbit USD Pricing Plans & Entitlements',
    keywords: ['price', 'pricing', 'cost', 'plan', 'plans', 'starter', 'growth', 'professional', 'business', 'enterprise', 'usd', 'monthly', 'annual', 'daily', 'weekly', 'discount', 'overage', 'how much'],
    answer:
      'All Database Orbit plans are billed transparently in **USD**:\n\n' +
      '- **Starter — $29/mo**: 1 database instance, 10 GB storage, 100 GB transfer, daily backups, basic monitoring.\n' +
      '- **Growth — $99/mo**: Up to 3 instances, 50 GB storage, 500 GB transfer, automated backups, advanced monitoring, team collaboration.\n' +
      '- **Professional — $249/mo**: Up to 10 instances, 200 GB storage, 2 TB transfer, high-capacity compute, advanced analytics.\n' +
      '- **Business — $599/mo**: Up to 25 instances, 500 GB storage, 5 TB transfer, dedicated support channel, enhanced backup policies.\n' +
      '- **Enterprise — Custom**: Custom dedicated infrastructure allocations and tailored agreements.\n\nAnnual billing applies a configurable discount (default 17%). Use the **Interactive USD Workload Estimator** on `/pricing` to model instances, storage and transfer.',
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
      'Database Orbit bills all plans in **USD** using an embedded PCI-DSS compliant card form directly inside `/dashboard/billing` and `/dashboard/payment-settings`. Database Orbit never sees or stores raw card numbers.\n\nEvery charge is verified server-side, recorded in an immutable internal **Billing Ledger**, and immediately generates a downloadable **PDF invoice** accessible from `/dashboard/invoices` and emailed automatically to your billing address.',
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
      'Database Orbit’s metering engine tracks resource usage with deterministic idempotency keys (`meter:<org>:<resource>:<type>:<hour>`) so retries never double-charge.\n\nEstimated mid-period usage is always displayed separately from finalized invoice charges. Organizations can configure a monthly USD budget and alert threshold (e.g., 80%) in `/dashboard/usage` or via `PUT /v1/usage/budget`.',
    sources: [
      { title: 'Docs: Usage & Billing', href: '/docs/usage-and-billing' },
      { title: 'Usage Dashboard', href: '/dashboard/usage' },
    ],
    followUps: ['Show Database Orbit USD pricing plans and quotas', 'How does USD billing, card checkout, and PDF invoicing work?'],
  },
  {
    id: 'connect-database',
    category: 'Operations',
    title: 'Connecting Your Application to a Database Orbit Instance',
    keywords: ['connect', 'connection', 'uri', 'string', 'driver', 'node', 'python', 'mongosh', 'psql', 'mysql', 'compass', 'password', 'user', 'rotate', 'credentials'],
    answer:
      'To connect securely from your application or GUI client:\n\n' +
      '1. **Open Connect Modal**: Click **Connect** on any `ACTIVE` deployment in `/dashboard/databases`.\n' +
      '2. **Copy Your Connection URI**: Click **Reveal Password** to view your encrypted admin credentials, or create a dedicated least-privilege database user in the **Database Users** tab (`POST /v1/databases/:id/users`).\n' +
      '3. **Connect**: Paste the `postgresql://`, `mysql://`, or `mongodb://` URI into Node.js, Python, PHP, `psql`, `mysql`, `mongosh`, TablePlus, DBeaver, or MongoDB Compass.',
    codeSnippet: {
      label: 'Fetch Connection Info (Node.js)',
      language: 'javascript',
      code: `const { data } = await fetch("https://api.databaseorbit.com/v1/databases/DB_ID/connection", {
  headers: { "X-API-Key": process.env.DATABASEORBIT_API_KEY }
}).then(r => r.json());
// Use data.uri with your secret-managed password`,
    },
    sources: [
      { title: 'Docs: Connection Management', href: '/docs/connection-management' },
      { title: 'Databases Console', href: '/dashboard/databases' },
    ],
    followUps: ['How do I deploy a PostgreSQL database via REST API?', 'How are database credentials and API keys secured?'],
  },
  {
    id: 'provisioning-engine',
    category: 'Operations',
    title: 'Provisioning Engine & Readiness Verification',
    keywords: ['provision', 'provisioning', 'deploy', 'deployment', 'job', 'queue', 'idempotency', 'state', 'pending', 'queued', 'active', 'reconcile'],
    answer:
      'Database provisioning is asynchronous, idempotent, and verified end-to-end:\n\n' +
      '1. `POST /v1/databases` validates account status, active subscription, plan instance limits, and region.\n' +
      '2. Creates a `DeploymentJob` keyed by `(organizationId, Idempotency-Key)` and returns `202 Accepted` (`QUEUED`).\n' +
      '3. Database Orbit provisions an isolated container + persistent volume, **pings the database engine until it accepts connections**, marks the deployment `ACTIVE`, and emails you once ready.',
    sources: [
      { title: 'Docs: Database Provisioning', href: '/docs/database-provisioning' },
      { title: 'Monitoring Console', href: '/dashboard/monitoring' },
    ],
    followUps: ['How do I deploy a PostgreSQL database via REST API?', 'How do I connect my app to a Database Orbit database?'],
  },
  {
    id: 'backups-dr',
    category: 'Operations',
    title: 'Backups, Snapshots & Disaster Recovery',
    keywords: ['backup', 'backups', 'restore', 'recovery', 'snapshot', 'retention', 'disaster'],
    answer:
      'Database Orbit provides on-demand compressed backups and in-place restores across **PostgreSQL**, **MySQL**, and **MongoDB**:\n\n' +
      '- **Trigger Snapshots**: Run `POST /v1/databases/:id/backups` or click **Create Manual Backup** in the deployment Backups tab.\n' +
      '- **Verified Completion**: Backups are only marked `COMPLETED` once the compressed archive is verified on disk with its exact byte size.\n' +
      '- **Protected Restores**: Restores require typing the exact deployment name (`confirmName`) and record a full audit trail.',
    sources: [
      { title: 'Backups Console', href: '/dashboard/backups' },
      { title: 'Developer Resources', href: '/resources' },
    ],
    followUps: ['Which database engines does Database Orbit support?', 'How does the provisioning engine work?'],
  },
  {
    id: 'security-rbac-mfa',
    category: 'Security',
    title: 'Security, AES-256-GCM Encryption, MFA, RBAC & Scoped API Keys',
    keywords: ['security', 'secure', 'encryption', 'aes', 'mfa', 'totp', 'rbac', 'role', 'roles', 'permission', 'permissions', 'api key', 'api keys', 'secret', 'secrets', 'tenant', 'isolation'],
    answer:
      'Database Orbit enforces defense-in-depth across every request:\n\n' +
      '- **Secret Encryption**: Infrastructure credentials, MFA secrets, and database passwords are encrypted at rest with **AES-256-GCM** using unique 12-byte IVs.\n' +
      '- **8-Role RBAC & Tenant Isolation**: `CUSTOMER`, `ORGANIZATION_OWNER`, `ORGANIZATION_ADMIN`, `DEVELOPER`, `BILLING_MANAGER`, `SUPPORT_AGENT`, `PLATFORM_ADMIN`, and `SUPER_ADMIN`.\n' +
      '- **TOTP MFA & Rotating Sessions**: Google Authenticator QR setup + 8 single-use recovery codes + rotating SHA-256 refresh tokens.\n' +
      '- **Scoped API Keys**: `cb_live_...` keys store only a SHA-256 hash, display the raw secret once at creation, enforce explicit permission scopes, and bind strictly to one organization.',
    sources: [
      { title: 'Docs: Authentication', href: '/docs/authentication' },
      { title: 'Docs: API Keys', href: '/docs/api-keys' },
      { title: 'Account Security Settings', href: '/dashboard/settings' },
    ],
    followUps: ['How do I connect my app to a Database Orbit database?', 'Show Database Orbit USD pricing plans and quotas'],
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
      '- **`409 PROVIDER_UNCONFIGURED`**: Infrastructure node credentials have not yet been configured by an administrator.\n' +
      '- **`429 RATE_LIMITED`**: Back off exponentially and retry with the same `Idempotency-Key`.',
    sources: [
      { title: 'Docs: Error Handling', href: '/docs/error-handling' },
      { title: 'System Status', href: '/status' },
    ],
    followUps: ['How do I connect my app to a Database Orbit database?', 'Show Database Orbit USD pricing plans and quotas'],
  },
];

const SYNONYMS: Record<string, string[]> = {
  mongo: ['mongodb', 'cluster', 'nosql'],
  mongodb: ['mongo', 'cluster'],
  pg: ['postgres', 'postgresql', 'sql'],
  postgres: ['postgresql', 'sql'],
  price: ['pricing', 'cost', 'usd', 'plan', 'plans'],
  cost: ['pricing', 'price', 'usd', 'billing', 'overage'],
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
        'Hello! I am the **Database Orbit AI Assistant**, trained on Database Orbit Cloud (PostgreSQL 16, MySQL 8.0, and MongoDB 7), USD pricing plans, REST API endpoints, backups, RBAC security, and deployment workflows.\n\nAsk me anything about deploying, connecting your application, pricing, or troubleshooting.',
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
      if (doc.isCustom && score > 0) score += 2.5;
      return { doc, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0 || scored[0].score < 2.2) {
    return {
      reply:
        'I did not find an exact match in my current Database Orbit training corpus for that question. You can explore our full documentation, check USD pricing, or contact support.',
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
