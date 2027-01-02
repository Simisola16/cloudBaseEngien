/**
 * Orbito — Database Orbit AI knowledge corpus & BM25/synonym retrieval engine.
 * Shared between backend/api (augmented with live DB VPS/plan pricing, custom admin
 * training docs, and human support handoff) and frontend/web (for instant offline-safe
 * fallback). 100% white-labeled as Database Orbit — never mentions upstream vendors.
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

export type AssistantAction = 'REQUEST_HUMAN_EMAIL' | 'REQUEST_HUMAN_TICKET';

export interface AssistantReply {
  reply: string;
  confidence: number;
  mode: 'trained-rag' | 'trained-rag-llm' | 'trained-local';
  sources: Array<{ title: string; href: string }>;
  suggestedFollowUps: string[];
  codeSnippet?: { label: string; language: string; code: string };
  matchedTopics: string[];
  /** Signals the chat widget to render an inline human-support escalation card. */
  action?: AssistantAction;
}

export const ORBITO_NAME = 'Orbito';

export const ASSISTANT_STARTER_PROMPTS = [
  'Show Cloud VPS plans & USD pricing',
  'Which Linux & Windows OS options are available?',
  'How do I connect to my VPS via SSH or Windows RDP?',
  'How do card billing, auto-renewal & invoices work?',
  'How do I secure my account with Google Authenticator?',
  'I want to talk to a human',
];

const HUMAN_ESCALATION_RE =
  /\b(human|real\s+person|actual\s+person|live\s+(agent|chat|support|person|rep|representative|human)|talk\s+(to|with)\s+(a\s+|an\s+|your\s+)?(human|someone|person|agent|support|admin|rep|representative|staff|team|sales|engineer)|speak\s+(to|with)\s+(a\s+|an\s+|your\s+)?(human|someone|person|agent|support|admin|rep|representative|staff|team|sales|engineer)|connect\s+(me\s+)?(to|with)\s+(a\s+|an\s+|your\s+)?(human|agent|support|someone|person|admin|team|engineer)|customer\s+(service|care|support|rep|representative)|contact\s+(a\s+)?(human|support|admin|team)|need\s+(a\s+)?(human|real\s+person|live\s+agent)|want\s+(a\s+)?(human|real\s+person|live\s+agent)|get\s+(me\s+)?(a\s+)?human|support\s+agent|human\s+support|representative|escalate|chat\s+with\s+(a\s+)?(human|someone|support))\b/i;

export function isHumanSupportRequest(query: string): boolean {
  return HUMAN_ESCALATION_RE.test(query.trim());
}

export const BUILTIN_TRAINING_DOCS: AssistantDoc[] = [
  {
    id: 'orbito-identity',
    category: 'About',
    title: 'Meet Orbito — Database Orbit AI',
    keywords: [
      'orbito',
      'who are you',
      'what is your name',
      'your name',
      'ai assistant',
      'bot',
      'who is orbito',
      'what can you do',
      'help me',
    ],
    answer:
      'I am **Orbito**, the official AI assistant for **Database Orbit** (`databaseorbit.com`).\n\n' +
      'I can answer any question about Database Orbit, including:\n' +
      '- **Cloud VPS Hosting** — Linux (`$22–$87/mo`) & licensed Windows Server (`$39–$165/mo`) plans, CPU/RAM/SSD specs, OS choices, and 8 global regions\n' +
      '- **Deployment & Access** — Ordering a server, SSH & Windows RDP login, encrypted credentials, power controls, and OS reinstalls\n' +
      '- **Billing & Payments** — Embedded USD card checkout, saved payment methods, automatic renewals, PDF invoices, and custom enterprise plans\n' +
      '- **Security & Account** — Sign-up, Google Authenticator MFA, team workspaces, API keys, and managed databases\n' +
      '- **Human Support** — Just ask to **talk to a human** anytime and I will connect you directly with our team.',
    sources: [
      { title: 'Cloud VPS Hosting', href: '/vps' },
      { title: 'Pricing', href: '/pricing' },
    ],
    followUps: [
      'Show Cloud VPS plans & USD pricing',
      'How do I deploy a Cloud VPS?',
      'I want to talk to a human',
    ],
  },
  {
    id: 'overview-platform',
    category: 'Platform',
    title: 'What Is Database Orbit?',
    keywords: [
      'database orbit',
      'orbit',
      'what is database orbit',
      'about database orbit',
      'platform',
      'overview',
      'how does it work',
      'services',
      'offer',
      'sell',
      'products',
    ],
    answer:
      '**Database Orbit** (`databaseorbit.com`) is a cloud infrastructure platform offering **automated Linux & Windows Cloud VPS servers** alongside managed cloud infrastructure, transparent USD billing, instant PDF invoicing, team workspaces with RBAC, and Google Authenticator MFA security.\n\n' +
      'Every Cloud VPS ships with dedicated vCPU cores, high-speed SSD storage, a dedicated IPv4 address, full root (Linux SSH) or Administrator (Windows RDP) access, and instant self-service controls directly in your dashboard.',
    sources: [
      { title: 'Cloud VPS Plans', href: '/vps' },
      { title: 'About Database Orbit', href: '/about' },
      { title: 'Documentation', href: '/docs/introduction' },
    ],
    followUps: [
      'Show Cloud VPS plans & USD pricing',
      'Which Linux & Windows OS options are available?',
      'What data center regions are available?',
    ],
  },
  {
    id: 'vps-pricing-plans',
    category: 'Cloud VPS',
    title: 'Cloud VPS Plans & USD Pricing',
    keywords: [
      'vps',
      'price',
      'pricing',
      'cost',
      'plan',
      'plans',
      'package',
      'packages',
      'tier',
      'tiers',
      'how much',
      'cheapest',
      'affordable',
      'cloud core',
      'cloud pro',
      'cloud ultra',
      '22',
      '60',
      '72',
      '80',
      '87',
      'cpu',
      'cores',
      'ram',
      'ssd',
      'storage',
      'bandwidth',
      'mbps',
      'specs',
      'specifications',
      'usd',
    ],
    answer:
      'Database Orbit offers high-performance **Cloud VPS** tiers billed transparently in **USD/month** with dedicated IPv4 and full Linux SSH or licensed Windows Server RDP access:\n\n' +
      '- **Cloud Core 4 — $22/mo Linux · $39/mo Windows**: 4 CPU Cores · 8 GB RAM · 80 GB SSD · 200 Mbps Unmetered\n' +
      '- **Cloud Core 14 — $60/mo Linux · $89/mo Windows**: 14 CPU Cores · 14 GB RAM · 1200 GB SSD · 300 Mbps Unmetered\n' +
      '- **Cloud Core 16 — $72/mo Linux · $119/mo Windows**: 16 CPU Cores · 40 GB RAM · 1200 GB SSD · 500 Mbps Unmetered\n' +
      '- **Cloud Pro 16 — $80/mo Linux · $149/mo Windows**: 16 CPU Cores · 60 GB RAM · 1800 GB SSD · 750 Mbps Unmetered\n' +
      '- **Cloud Ultra 16 — $87/mo Linux · $165/mo Windows**: 16 CPU Cores · 64 GB RAM · 1800 GB SSD · 900 Mbps Unmetered\n\n' +
      'Windows Server plans include full Microsoft Windows Server licensing with Administrator RDP access. Need custom hardware specs or a tailored monthly quote? Click **Contact Sales** or ask me to connect you with a human specialist.',
    sources: [
      { title: 'Cloud VPS Catalogue', href: '/vps' },
      { title: 'Deploy a VPS', href: '/dashboard/vps/new' },
      { title: 'Pricing Overview', href: '/pricing' },
    ],
    followUps: [
      'Which Linux & Windows OS options are available?',
      'What data center regions are available?',
      'How do I deploy a Cloud VPS?',
    ],
  },
  {
    id: 'vps-operating-systems',
    category: 'Cloud VPS',
    title: 'Supported Operating Systems (Linux & Windows Server)',
    keywords: [
      'os',
      'operating system',
      'operating systems',
      'linux',
      'windows',
      'windows server',
      'windows 2022',
      'windows 2025',
      'ubuntu',
      'ubuntu 24',
      'ubuntu 22',
      'debian',
      'rocky',
      'almalinux',
      'alma',
      'rdp',
      'remote desktop',
      'distro',
      'image',
    ],
    answer:
      'Every Database Orbit Cloud VPS supports both **Linux** and **licensed Windows Server** out of the box:\n\n' +
      '**Linux Distributions (Full Root SSH):**\n' +
      '- **Ubuntu 24.04 LTS x64** (recommended for web apps, Docker & APIs)\n' +
      '- **Ubuntu 22.04 LTS x64**\n' +
      '- **Debian 12 x64 (Bookworm)**\n' +
      '- **Rocky Linux 9 x64**\n' +
      '- **AlmaLinux 9 x64**\n\n' +
      '**Windows Server (Full Administrator RDP):**\n' +
      '- **Windows Server 2022 Standard x64**\n' +
      '- **Windows Server 2025 Standard x64**\n\n' +
      'You can also trigger a fresh **OS Reinstall** anytime directly from your server control panel in `/dashboard/vps`.',
    sources: [
      { title: 'Cloud VPS Options', href: '/vps' },
      { title: 'Deploy New VPS', href: '/dashboard/vps/new' },
    ],
    followUps: [
      'How do I connect to my VPS via SSH or Windows RDP?',
      'Show Cloud VPS plans & USD pricing',
    ],
  },
  {
    id: 'vps-regions',
    category: 'Cloud VPS',
    title: 'Global Data Center Regions & Locations',
    keywords: [
      'region',
      'regions',
      'location',
      'locations',
      'country',
      'countries',
      'datacenter',
      'data center',
      'where',
      'usa',
      'us',
      'united states',
      'europe',
      'eu',
      'germany',
      'uk',
      'london',
      'singapore',
      'asia',
      'tokyo',
      'japan',
      'australia',
      'sydney',
      'latency',
    ],
    answer:
      'You can deploy your Database Orbit Cloud VPS across **8 global regions** for low latency wherever your users are:\n\n' +
      '- **Europe:** European Union (Germany) · United Kingdom (London)\n' +
      '- **North America:** United States (East) · United States (Central) · United States (West)\n' +
      '- **Asia-Pacific:** Singapore · Tokyo, Japan · Sydney, Australia\n\n' +
      'Simply pick your preferred region during checkout in `/dashboard/vps/new`.',
    sources: [
      { title: 'Explore VPS Regions', href: '/vps' },
      { title: 'Deploy New VPS', href: '/dashboard/vps/new' },
    ],
    followUps: [
      'Show Cloud VPS plans & USD pricing',
      'How fast is a Cloud VPS deployed after payment?',
    ],
  },
  {
    id: 'vps-how-to-deploy',
    category: 'Cloud VPS',
    title: 'How to Order & Deploy a Cloud VPS',
    keywords: [
      'deploy',
      'order',
      'buy',
      'purchase',
      'get started',
      'start',
      'how to buy',
      'how to order',
      'how fast',
      'how long',
      'provisioning',
      'instant',
      'setup',
      'launch',
    ],
    answer:
      'Launching a dedicated Cloud VPS on Database Orbit takes just 4 quick steps:\n\n' +
      '1. **Create or Sign In to Your Account** at `/auth/sign-up` (takes under a minute).\n' +
      '2. **Choose Your Configuration** at `/dashboard/vps/new` — pick your VPS tier, Linux or Windows OS, global region, and server label.\n' +
      '3. **Complete Secure USD Card Payment** — pay with your credit/debit card or saved payment method. Your PDF invoice is emailed immediately.\n' +
      '4. **Automatic Provisioning** — your dedicated server deploys automatically (typically **1–5 minutes for Linux** and **5–15 minutes for Windows Server**). As soon as it is `ACTIVE`, you receive an email and in-app notification with your dedicated IPv4 and encrypted login credentials.',
    sources: [
      { title: 'Deploy a Cloud VPS', href: '/dashboard/vps/new' },
      { title: 'Create Account', href: '/auth/sign-up' },
    ],
    followUps: [
      'How do I connect to my VPS via SSH or Windows RDP?',
      'How do card billing, auto-renewal & invoices work?',
    ],
  },
  {
    id: 'vps-connect-ssh-rdp',
    category: 'Cloud VPS',
    title: 'Connecting to Your VPS (Linux SSH & Windows RDP)',
    keywords: [
      'connect',
      'ssh',
      'rdp',
      'remote desktop',
      'login',
      'log in',
      'credentials',
      'password',
      'root',
      'administrator',
      'ip',
      'ip address',
      'ipv4',
      'port',
      '22',
      '3389',
      'putty',
      'terminal',
      'reveal',
    ],
    answer:
      'Once your server status turns **Running (`ACTIVE`)** in `/dashboard/vps`, click your server and press **Reveal Credentials** to view your AES-256-GCM encrypted password:\n\n' +
      '- **Linux Servers (SSH on Port `22`):** Open Terminal, PowerShell, or PuTTY and run `ssh admin@<YOUR_SERVER_IP>` (or your custom username), then enter your revealed password.\n' +
      '- **Windows Server (RDP on Port `3389`):** Open **Remote Desktop Connection** (`mstsc` on Windows or Windows App on macOS), enter `<YOUR_SERVER_IP>:3389`, sign in with username `admin` (or the custom username shown in your credentials panel), and paste your revealed password.\n\n' +
      'For best security, we recommend changing your server password after your first login.',
    codeSnippet: {
      label: 'Connect to Linux VPS via SSH',
      language: 'bash',
      code: 'ssh admin@YOUR_SERVER_IP',
    },
    sources: [
      { title: 'My Cloud VPS Servers', href: '/dashboard/vps' },
    ],
    followUps: [
      'How do power controls and OS reinstalls work?',
      'How do I secure my account with Google Authenticator?',
    ],
  },
  {
    id: 'vps-power-controls',
    category: 'Cloud VPS',
    title: 'VPS Power Controls, OS Reinstall & Cancellation',
    keywords: [
      'power',
      'start',
      'stop',
      'reboot',
      'restart',
      'shutdown',
      'reinstall',
      'reset os',
      'wipe',
      'format',
      'cancel',
      'terminate',
      'delete server',
      'destroy',
      'suspend',
      'resume',
    ],
    answer:
      'You have full self-service lifecycle controls inside `/dashboard/vps` for every server you own:\n\n' +
      '- **Start / Stop / Reboot:** Power your server on, shut it down, or send a clean reboot signal anytime.\n' +
      '- **Reinstall OS:** Rebuild your server with a fresh OS installation and automatically generate a brand-new encrypted root/Administrator password.\n' +
      '- **Cancel or Terminate:** Choose **Cancel at Period End** (keeps your server running until the end of your paid cycle with no future charges) or **Terminate Immediately** to permanently delete the server right away.\n\n' +
      '_Note: Powered-off (`STOPPED`) servers keep their dedicated IPv4 and SSD storage reserved, so billing continues until canceled._',
    sources: [
      { title: 'Manage My VPS Servers', href: '/dashboard/vps' },
    ],
    followUps: [
      'How do card billing, auto-renewal & invoices work?',
      'I want to talk to a human',
    ],
  },
  {
    id: 'billing-payments-autorenew',
    category: 'Billing & Payments',
    title: 'USD Card Billing, Payment Settings, Auto-Renewal & PDF Invoices',
    keywords: [
      'billing',
      'payment',
      'payments',
      'pay',
      'card',
      'credit card',
      'debit card',
      'visa',
      'mastercard',
      'verve',
      'amex',
      'checkout',
      'invoice',
      'invoices',
      'pdf',
      'receipt',
      'auto renew',
      'auto-renew',
      'automatic',
      'recurring',
      'save card',
      'payment method',
      'payment settings',
      'declined',
      'failed payment',
      'dunning',
      'grace period',
      'ledger',
    ],
    answer:
      'All Database Orbit plans and Cloud VPS servers are billed transparently in **USD**:\n\n' +
      '- **Secure Embedded Card Checkout:** Pay with **Visa, Mastercard, or American Express** (international USD-enabled cards) directly inside Database Orbit. Card details are tokenized securely — Database Orbit never stores raw card numbers or CVV codes.\n' +
      '- **Saved Cards & Auto-Renewal:** Add or manage your default card anytime in `/dashboard/payment-settings`. Active VPS servers and subscriptions renew automatically on your billing date so your services stay online without interruption.\n' +
      '- **Instant PDF Invoices:** Every verified payment creates an immutable ledger record, emails your receipt immediately, and provides a downloadable **PDF invoice** in `/dashboard/invoices`.\n' +
      '- **Payment Retries & Protection:** If a renewal charge fails, we notify you immediately and retry before suspending a server, giving you time to update your card in `/dashboard/payment-settings`.',
    sources: [
      { title: 'Payment Settings', href: '/dashboard/payment-settings' },
      { title: 'Invoices & PDFs', href: '/dashboard/invoices' },
      { title: 'Billing Console', href: '/dashboard/billing' },
    ],
    followUps: [
      'What is your refund and cancellation policy?',
      'Show Cloud VPS plans & USD pricing',
      'I want to talk to a human',
    ],
  },
  {
    id: 'account-auth-mfa',
    category: 'Account & Security',
    title: 'Account Sign-Up, Password Reset, Teams & Google Authenticator MFA',
    keywords: [
      'account',
      'sign up',
      'signup',
      'register',
      'create account',
      'sign in',
      'signin',
      'forgot password',
      'reset password',
      'verify email',
      'verification',
      'mfa',
      '2fa',
      'two factor',
      'google authenticator',
      'authenticator',
      'totp',
      'recovery codes',
      'team',
      'invite',
      'member',
      'organization',
      'workspace',
      'rbac',
      'role',
    ],
    answer:
      'Managing your Database Orbit account and team security:\n\n' +
      '- **Sign Up & Verification:** Register at `/auth/sign-up` with your name, email, and strong password. Verify your email using the confirmation link sent to your inbox.\n' +
      '- **Google Authenticator (2FA / MFA):** Open `/dashboard/settings` to scan your QR code in **Google Authenticator** (or any TOTP app) and save your **8 single-use recovery codes**.\n' +
      '- **Password Reset:** Use `/auth/reset-password` anytime to securely reset a forgotten password via email.\n' +
      '- **Team Workspaces & RBAC:** Invite teammates in `/dashboard/team` with role-based permissions (`Organization Owner`, `Organization Admin`, `Developer`, `Billing Manager`).',
    sources: [
      { title: 'Create Account', href: '/auth/sign-up' },
      { title: 'Security & MFA Settings', href: '/dashboard/settings' },
      { title: 'Team Management', href: '/dashboard/team' },
    ],
    followUps: [
      'How does Database Orbit protect my data and credentials?',
      'How do I deploy a Cloud VPS?',
    ],
  },
  {
    id: 'custom-enterprise-plans',
    category: 'Pricing & Sales',
    title: 'Custom Plans, Enterprise Deals & Dedicated Allocations',
    keywords: [
      'custom',
      'custom plan',
      'enterprise',
      'quote',
      'bulk',
      'resell',
      'reseller',
      'sales',
      'contact sales',
      'discount',
      'volume',
      'dedicated',
      'high memory',
      'sla',
      'negotiate',
      'special price',
    ],
    answer:
      'Need custom CPU/RAM/SSD sizing, multiple Cloud VPS nodes, volume discounts, or a tailored USD price?\n\n' +
      '- Our team can assign a **Custom Plan** directly to your Database Orbit workspace at an agreed USD rate.\n' +
      '- Submit your requirements on `/contact-sales`, or simply ask me to **connect you with a human** right now and our sales engineering team will reply directly to your email.',
    sources: [
      { title: 'Contact Sales', href: '/contact-sales' },
      { title: 'Enterprise Solutions', href: '/solutions/enterprise' },
    ],
    followUps: [
      'I want to talk to a human',
      'Show Cloud VPS plans & USD pricing',
    ],
  },
  {
    id: 'refunds-cancellations',
    category: 'Billing & Payments',
    title: 'Cancellations, Billing Disputes & Refund Requests',
    keywords: [
      'refund',
      'refunds',
      'money back',
      'chargeback',
      'dispute',
      'wrong charge',
      'double charge',
      'overcharged',
      'billing issue',
      'cancel subscription',
    ],
    answer:
      'You can cancel any active VPS server or subscription directly from your dashboard (`/dashboard/vps` or `/dashboard/billing`) to stop all future renewals immediately.\n\n' +
      'For **refund requests, duplicate charge reviews, or billing adjustments**, every payment is tracked in our immutable billing ledger so our billing team can verify and resolve issues quickly. Ask me to **talk to a human** to connect directly with our billing specialists.',
    sources: [
      { title: 'Billing & Subscriptions', href: '/dashboard/billing' },
      { title: 'Terms of Service', href: '/legal/terms' },
    ],
    followUps: [
      'I want to talk to a human',
      'How do card billing, auto-renewal & invoices work?',
    ],
  },
  {
    id: 'security-encryption-trust',
    category: 'Account & Security',
    title: 'Security, AES-256-GCM Encryption & Privacy',
    keywords: [
      'security',
      'secure',
      'encryption',
      'aes',
      'tls',
      'ssl',
      'https',
      'pci',
      'privacy',
      'gdpr',
      'audit',
      'audit log',
      'safe',
      'trust',
      'protection',
    ],
    answer:
      'Database Orbit enforces enterprise-grade security across every layer:\n\n' +
      '- **Encryption at Rest & in Transit:** Server passwords, MFA secrets, and sensitive credentials are encrypted with **AES-256-GCM** using unique IVs, and all traffic is protected with strict HTTPS/TLS and HSTS.\n' +
      '- **PCI-DSS Tokenized Payments:** Raw card numbers and CVVs are never stored on Database Orbit servers.\n' +
      '- **Tenant Isolation & Audit Logs:** Every workspace is strictly isolated with role-based access control (RBAC), rotating refresh tokens, and full activity audit trails.',
    sources: [
      { title: 'Privacy Policy', href: '/legal/privacy' },
      { title: 'Docs: Authentication', href: '/docs/authentication' },
    ],
    followUps: [
      'How do I secure my account with Google Authenticator?',
      'How do I connect to my VPS via SSH or Windows RDP?',
    ],
  },
  {
    id: 'managed-databases-engines',
    category: 'Databases & API',
    title: 'Managed Databases (PostgreSQL, MySQL & MongoDB)',
    keywords: [
      'database',
      'databases',
      'dbaas',
      'postgres',
      'postgresql',
      'mysql',
      'mongodb',
      'mongo',
      'nosql',
      'sql',
      'cluster',
      'connection string',
      'uri',
      'backup',
      'backups',
      'restore',
    ],
    answer:
      'Database Orbit’s primary offering right now is **automated Linux & Windows Cloud VPS hosting** (`/vps`), where you can run PostgreSQL, MySQL, MongoDB, Docker, web apps, or Windows workloads with full root/Administrator control.\n\n' +
      'We also include built-in platform architecture for **Managed Databases** (PostgreSQL 16, MySQL 8.0, MongoDB 7), compressed backups/restores, and scoped developer API keys (`/dashboard/api-keys`). If you need a dedicated managed database setup, ask to **talk to a human** and our team can provision a tailored plan for you.',
    sources: [
      { title: 'Cloud VPS Hosting', href: '/vps' },
      { title: 'Documentation', href: '/docs' },
    ],
    followUps: [
      'Show Cloud VPS plans & USD pricing',
      'How do API keys and the REST API work?',
      'I want to talk to a human',
    ],
  },
  {
    id: 'api-keys-developers',
    category: 'Databases & API',
    title: 'Developer REST API & Scoped API Keys',
    keywords: [
      'api',
      'rest',
      'rest api',
      'api key',
      'api keys',
      'endpoint',
      'endpoints',
      'developer',
      'sdk',
      'curl',
      'webhook',
      'webhooks',
      'automate',
      'automation',
      'docs',
      'documentation',
    ],
    answer:
      'Database Orbit provides a structured REST API at `https://api.databaseorbit.com/v1` with OpenAPI documentation and scoped API keys:\n\n' +
      '- Create organization-scoped keys (`cb_live_...`) in `/dashboard/api-keys` (raw secret shown once, SHA-256 hashed at rest).\n' +
      '- Authenticate with `X-API-Key: <your-key>` or `Authorization: Bearer <token>`.\n' +
      '- Every response follows a clean `{ data, meta: { requestId } }` envelope with idempotency protection.',
    sources: [
      { title: 'API Reference', href: '/docs/api-reference' },
      { title: 'API Keys Console', href: '/dashboard/api-keys' },
    ],
    followUps: [
      'How does Database Orbit protect my data and credentials?',
      'Show Cloud VPS plans & USD pricing',
    ],
  },
  {
    id: 'troubleshooting-status',
    category: 'Support & Status',
    title: 'Troubleshooting, Uptime & Support Tickets',
    keywords: [
      'error',
      'errors',
      'issue',
      'problem',
      'broken',
      'not working',
      'down',
      'offline',
      'uptime',
      'status',
      'slow',
      'cant connect',
      'cannot connect',
      'troubleshoot',
      'fix',
      'ticket',
      'tickets',
      'notification',
      'notifications',
    ],
    answer:
      'Here are the fastest ways to resolve common issues on Database Orbit:\n\n' +
      '- **Server Still Deploying:** Linux servers usually finish in **1–5 minutes**; Windows Server installations take **5–15 minutes**. Refresh `/dashboard/vps` or watch your notification bell for the ready alert.\n' +
      '- **Card Declined at Checkout:** Ensure your Visa/Mastercard/Amex has international USD online payments enabled, sufficient balance, and matching billing details — or try another card in `/dashboard/payment-settings`.\n' +
      '- **Cannot Connect via SSH/RDP:** Verify the server status is **Running**, confirm port `22` (Linux) or `3389` (Windows), and copy the fresh password via **Reveal Credentials**.\n' +
      '- **Need Direct Help?** Check `/status` for live platform uptime, open a ticket in `/dashboard/support`, or ask me to **talk to a human** right now.',
    sources: [
      { title: 'System Status', href: '/status' },
      { title: 'Support Center', href: '/dashboard/support' },
    ],
    followUps: [
      'I want to talk to a human',
      'How do I connect to my VPS via SSH or Windows RDP?',
    ],
  },
  {
    id: 'account-email-change',
    category: 'Account & Security',
    title: 'Changing Your Account or Billing Email',
    keywords: [
      'change email',
      'chage email',
      'update email',
      'new email',
      'edit email',
      'account email',
      'login email',
      'billing email',
      'invoice email',
      'email address',
      'switch email',
    ],
    answer:
      'There are two email addresses on your **Database Orbit** account:\n\n' +
      '1. **Billing & PDF Invoice Email (Self-Service):** Go to **Dashboard → Payment Settings** (`/dashboard/payment-settings`), update the **Billing & PDF Invoice Email** field, and click **Save**. All future paid PDF receipts will go to that address immediately.\n' +
      '2. **Primary Login Email Address:** For account security, changing your sign-in email requires quick verification by our support team. Ask me to **talk to a human** right now (or open a ticket in `/dashboard/support`) with your desired new email address, and our team will update it for you.',
    sources: [
      { title: 'Payment Settings', href: '/dashboard/payment-settings' },
      { title: 'Support Center', href: '/dashboard/support' },
    ],
    followUps: [
      'I want to talk to a human',
      'How do I reset my password?',
      'How do I secure my account with Google Authenticator?',
    ],
  },
];

const STOP_WORDS = new Set([
  'how',
  'are',
  'you',
  'can',
  'could',
  'would',
  'should',
  'the',
  'for',
  'and',
  'with',
  'this',
  'that',
  'what',
  'from',
  'your',
  'have',
  'has',
  'want',
  'need',
  'does',
  'did',
  'will',
  'please',
  'just',
  'some',
  'about',
  'into',
  'here',
  'there',
  'they',
  'them',
  'then',
  'than',
  'been',
  'being',
  'were',
  'was',
  'my',
  'me',
  'we',
  'our',
  'is',
  'it',
  'in',
  'on',
  'to',
  'of',
  'at',
  'by',
  'do',
  'be',
]);

const SYNONYMS: Record<string, string[]> = {
  orbito: ['assistant', 'ai', 'bot'],
  vps: ['server', 'cloud', 'instance', 'virtual', 'compute', 'hosting'],
  server: ['vps', 'cloud', 'instance', 'deploy', 'hosting'],
  servers: ['vps', 'cloud', 'plans', 'hosting'],
  windows: ['rdp', 'remote', 'os', 'windows server'],
  rdp: ['windows', 'connect', 'remote desktop', '3389'],
  ssh: ['linux', 'connect', 'root', '22', 'terminal'],
  linux: ['ubuntu', 'debian', 'rocky', 'alma', 'ssh', 'os'],
  ubuntu: ['linux', 'os'],
  price: ['pricing', 'cost', 'usd', 'plan', 'plans', 'how much'],
  prices: ['pricing', 'cost', 'usd', 'plan', 'plans'],
  cost: ['pricing', 'price', 'usd', 'billing'],
  cheap: ['pricing', 'plans', 'cheapest', '22'],
  pay: ['payment', 'billing', 'card', 'checkout'],
  card: ['payment', 'billing', 'visa', 'mastercard', 'checkout'],
  cards: ['payment', 'billing', 'visa', 'mastercard'],
  invoice: ['invoices', 'pdf', 'receipt', 'billing'],
  deploy: ['order', 'buy', 'launch', 'provisioning', 'setup'],
  buy: ['order', 'deploy', 'pricing', 'plans'],
  order: ['buy', 'deploy', 'pricing', 'checkout'],
  location: ['region', 'regions', 'country', 'datacenter'],
  locations: ['region', 'regions', 'countries', 'datacenter'],
  usa: ['us', 'region', 'united states'],
  europe: ['eu', 'region', 'germany'],
  auth: ['authentication', 'login', 'mfa', '2fa', 'security', 'account'],
  '2fa': ['mfa', 'authenticator', 'google authenticator', 'security'],
  mfa: ['2fa', 'authenticator', 'google authenticator', 'security'],
  signup: ['sign up', 'register', 'account'],
  register: ['sign up', 'signup', 'account'],
  mongo: ['mongodb', 'database', 'nosql'],
  pg: ['postgres', 'postgresql', 'database'],
  postgres: ['postgresql', 'database'],
  help: ['troubleshoot', 'error', 'support', 'orbito'],
  human: ['support', 'agent', 'person', 'contact'],
  refund: ['refunds', 'cancel', 'billing', 'dispute'],
  chage: ['change', 'update', 'edit'],
  emial: ['email', 'email address'],
  email: ['email address', 'account email', 'billing email'],
  pasword: ['password', 'reset'],
  acount: ['account', 'profile'],
};

function tokenize(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/[^a-z0-9\s.-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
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
  options?: { isAuthenticated?: boolean },
): AssistantReply {
  const allDocs = [...extraDocs, ...BUILTIN_TRAINING_DOCS];
  const tokens = tokenize(query);
  const normalizedQuery = query.toLowerCase().trim();

  // 1. Human support escalation detection (highest priority)
  if (isHumanSupportRequest(normalizedQuery)) {
    if (options?.isAuthenticated) {
      return {
        reply:
          'I would be glad to connect you with a **Database Orbit** support specialist right away.\n\n' +
          'Since you are signed in, confirm your message below and I will open a priority support ticket on your account and notify our team immediately.',
        confidence: 1,
        mode: 'trained-local',
        action: 'REQUEST_HUMAN_TICKET',
        sources: [{ title: 'Support Center', href: '/dashboard/support' }],
        suggestedFollowUps: ['Show Cloud VPS plans & USD pricing', 'How do I connect to my VPS via SSH or Windows RDP?'],
        matchedTopics: ['Human Support Escalation'],
      };
    }

    return {
      reply:
        'I would be glad to connect you with a **Database Orbit** human support specialist right away.\n\n' +
        'Since you do not have a signed-in account yet, please share your **active email address** below (or type it directly in the chat) along with a quick summary of what you need help with. Our team will follow up directly in your inbox.',
      confidence: 1,
      mode: 'trained-local',
      action: 'REQUEST_HUMAN_EMAIL',
      sources: [
        { title: 'Create Free Account', href: '/auth/sign-up' },
        { title: 'Contact Sales', href: '/contact-sales' },
      ],
      suggestedFollowUps: ['Show Cloud VPS plans & USD pricing', 'How do I create an account?'],
      matchedTopics: ['Human Support Escalation'],
    };
  }

  // 2. Friendly greetings & conversational small talk
  if (
    /^(how\s+are\s+you(\s+doing)?|how'?s\s+it\s+going|how\s+do\s+you\s+do|what'?s\s+up|whats\s+up|how\s+are\s+things)\b[!.?\s]*$/i.test(
      normalizedQuery,
    )
  ) {
    return {
      reply:
        "I'm doing great — thanks for asking! I'm **Orbito**, your **Database Orbit** AI assistant.\n\n" +
        'How can I help you today? You can ask me about **Cloud VPS plans & pricing**, **Linux or Windows servers**, **billing & invoices**, or **account settings** — or ask to **speak with a human** anytime.',
      confidence: 1,
      mode: 'trained-local',
      sources: [
        { title: 'Cloud VPS Plans', href: '/vps' },
        { title: 'Pricing', href: '/pricing' },
      ],
      suggestedFollowUps: ASSISTANT_STARTER_PROMPTS.slice(0, 4),
      matchedTopics: ['Welcome'],
    };
  }

  if (/^(thanks|thank\s+you|thx|ty|appreciate\s+it|ok|okay|cool|great|awesome|bye|goodbye)\b[!.?\s]*$/i.test(normalizedQuery)) {
    return {
      reply:
        "You're very welcome! Let me know if there is anything else I can help you with on **Database Orbit**, or ask to **talk to a human** anytime.",
      confidence: 1,
      mode: 'trained-local',
      sources: [{ title: 'Cloud VPS Plans', href: '/vps' }],
      suggestedFollowUps: [
        'Show Cloud VPS plans & USD pricing',
        'I want to talk to a human',
      ],
      matchedTopics: ['Welcome'],
    };
  }

  if (
    !normalizedQuery ||
    /^(hi|hello|hey|yo|sup|greetings|good\s+morning|good\s+afternoon|good\s+evening)\b[!.?\s]*$/i.test(
      normalizedQuery,
    )
  ) {
    return {
      reply:
        'Hello! I am **Orbito**, your **Database Orbit** AI assistant.\n\n' +
        'Ask me anything about our **Linux & Windows Cloud VPS plans**, pricing, global regions, SSH/RDP access, card billing, PDF invoices, account security, or API — or let me know anytime if you would like to **speak with a human**.',
      confidence: 1,
      mode: 'trained-local',
      sources: [
        { title: 'Cloud VPS Plans', href: '/vps' },
        { title: 'Documentation', href: '/docs' },
      ],
      suggestedFollowUps: ASSISTANT_STARTER_PROMPTS.slice(0, 4),
      matchedTopics: ['Welcome'],
    };
  }

  // 3. Ranked BM25-style keyword + synonym matching across custom & built-in knowledge
  const scored = allDocs
    .map((doc) => {
      let score = 0;
      const titleLower = doc.title.toLowerCase();
      const bodyLower = doc.answer.toLowerCase();
      const kwSet = doc.keywords.map((k) => k.toLowerCase());

      if (normalizedQuery.includes(titleLower) || titleLower.includes(normalizedQuery)) score += 12;

      for (const kw of kwSet) {
        if (normalizedQuery.includes(kw)) score += kw.includes(' ') ? 7.5 : 4.5;
      }
      for (const tok of tokens) {
        if (kwSet.some((k) => k === tok)) score += 3.2;
        else if (kwSet.some((k) => k.includes(tok))) score += 1.6;
        if (titleLower.includes(tok)) score += 2.2;
        if (bodyLower.includes(tok)) score += 0.75;
      }
      if (doc.isCustom && score > 0) score += 3.0;
      return { doc, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0 || scored[0].score < 2.0) {
    return {
      reply:
        'I want to make sure you get an accurate answer about **Database Orbit**. I can help with **Cloud VPS plans & USD pricing**, **Linux & Windows Server OS options**, **global regions**, **SSH/RDP setup**, **card billing & invoices**, **Google Authenticator MFA**, and **custom enterprise quotes**.\n\n' +
        (liveContextNote ? `${liveContextNote}\n\n` : '') +
        'Could you rephrase your question slightly, or click **I want to talk to a human** below so a Database Orbit specialist can assist you directly?',
      confidence: 0.25,
      mode: 'trained-local',
      sources: [
        { title: 'Cloud VPS Hosting', href: '/vps' },
        { title: 'Documentation', href: '/docs' },
        { title: 'Contact Sales', href: '/contact-sales' },
      ],
      suggestedFollowUps: [
        'Show Cloud VPS plans & USD pricing',
        'How do I deploy a Cloud VPS?',
        'I want to talk to a human',
      ],
      matchedTopics: [],
    };
  }

  const top = scored[0].doc;
  const second = scored[1] && scored[1].score >= scored[0].score * 0.58 ? scored[1].doc : null;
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

  const followUps = top.followUps.length ? [...top.followUps] : ASSISTANT_STARTER_PROMPTS.slice(0, 2);
  if (!followUps.some((f) => /human/i.test(f))) {
    followUps.push('I want to talk to a human');
  }

  return {
    reply,
    confidence,
    mode: 'trained-local',
    sources: [...sourceMap.values()].slice(0, 4),
    suggestedFollowUps: followUps.slice(0, 4),
    codeSnippet: top.codeSnippet ?? second?.codeSnippet,
    matchedTopics: [top.title, ...(second ? [second.title] : [])],
  };
}
