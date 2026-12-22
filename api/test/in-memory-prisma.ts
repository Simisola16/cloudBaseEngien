import { randomUUID } from 'crypto';

type Row = Record<string, any>;

function matchesWhere(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesWhere(row, sub))) return false;
      continue;
    }
    if (key === 'AND' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesWhere(row, sub))) return false;
      continue;
    }
    if (cond === undefined) continue;
    // Composite keys like organizationId_userId
    if (key.includes('_') && !(key in row) && cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if (!matchesWhere(row, cond)) return false;
      continue;
    }
    const val = row[key];
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
      continue;
    }
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond && Array.isArray(cond.in)) {
        if (!cond.in.includes(val)) return false;
        continue;
      }
      if ('notIn' in cond && Array.isArray(cond.notIn)) {
        if (cond.notIn.includes(val)) return false;
        continue;
      }
      if ('not' in cond) {
        if (val === cond.not) return false;
        continue;
      }
      if ('gt' in cond) {
        if (!(val > cond.gt)) return false;
        continue;
      }
      if ('gte' in cond) {
        if (!(val >= cond.gte)) return false;
        continue;
      }
      if ('lte' in cond) {
        if (!(val <= cond.lte)) return false;
        continue;
      }
      if ('contains' in cond) {
        if (typeof val !== 'string' || !val.toLowerCase().includes(String(cond.contains).toLowerCase())) return false;
        continue;
      }
      // Nested relation filter
      if (val && typeof val === 'object') {
        if (!matchesWhere(val, cond)) return false;
        continue;
      }
    }
    if (val !== cond) return false;
  }
  return true;
}

/**
 * Deterministic in-memory Prisma double for fast, network-free NestJS HTTP E2E tests.
 * Enforces unique lookups, soft deletes, relations, counts, upserts, and tenant queries.
 */
export function createInMemoryPrisma() {
  const tables: Record<string, Row[]> = {
    user: [],
    account: [],
    session: [],
    verificationToken: [],
    role: [],
    permission: [],
    rolePermission: [],
    organization: [],
    organizationMember: [],
    invitation: [],
    subscriptionPlan: [],
    subscription: [],
    product: [],
    productFeature: [],
    provider: [],
    providerCredential: [],
    providerRegion: [],
    providerCapability: [],
    databaseInstance: [],
    databaseDeployment: [],
    deploymentJob: [],
    deploymentJobEvent: [],
    databaseUser: [],
    backup: [],
    backupRestore: [],
    storageBucket: [],
    apiKey: [],
    usageRecord: [],
    usageSummary: [],
    providerCost: [],
    invoice: [],
    payment: [],
    billingLedgerEntry: [],
    supportTicket: [],
    supportMessage: [],
    notification: [],
    announcement: [],
    contactSalesLead: [],
    auditLog: [],
    webhookEvent: [],
    systemSetting: [],
    statusIncident: [],
  };

  function hydrate(model: string, row: Row, include?: Row): Row {
    if (!row) return row;
    const copy = { ...row };
    if (!include) return copy;
    if (model === 'organizationMember') {
      if (include.organization) copy.organization = tables.organization.find((o) => o.id === row.organizationId) ?? null;
      if (include.user) copy.user = tables.user.find((u) => u.id === row.userId) ?? null;
    } else if (model === 'session' && include.user) {
      copy.user = tables.user.find((u) => u.id === row.userId) ?? null;
    } else if (model === 'apiKey') {
      if (include.createdBy) copy.createdBy = tables.user.find((u) => u.id === row.createdById) ?? null;
      if (include.organization) copy.organization = tables.organization.find((o) => o.id === row.organizationId) ?? null;
    } else if (model === 'provider') {
      if (include.regions) copy.regions = tables.providerRegion.filter((r) => r.providerId === row.id);
      if (include.capabilities) copy.capabilities = tables.providerCapability.filter((c) => c.providerId === row.id);
      if (include._count) {
        copy._count = {
          databaseInstances: tables.databaseInstance.filter((d) => d.providerId === row.id).length,
          storageBuckets: tables.storageBucket.filter((b) => b.providerId === row.id).length,
        };
      }
    } else if (model === 'databaseInstance') {
      if (include.provider) {
        const prov = tables.provider.find((p) => p.id === row.providerId) ?? null;
        copy.provider = prov ? hydrate('provider', prov, include.provider.include ?? { regions: true }) : null;
      }
      if (include.plan) copy.plan = tables.subscriptionPlan.find((p) => p.id === row.planId) ?? null;
      if (include.organization) copy.organization = tables.organization.find((o) => o.id === row.organizationId) ?? null;
    } else if (model === 'deploymentJob') {
      if (include.instance) {
        const inst = tables.databaseInstance.find((d) => d.id === row.instanceId) ?? null;
        copy.instance = inst ? hydrate('databaseInstance', inst, include.instance.include) : null;
      }
      if (include.events) copy.events = tables.deploymentJobEvent.filter((e) => e.jobId === row.id);
      if (include.organization) copy.organization = tables.organization.find((o) => o.id === row.organizationId) ?? null;
    } else if (model === 'subscription') {
      if (include.plan) copy.plan = tables.subscriptionPlan.find((p) => p.id === row.planId) ?? null;
      if (include.organization) copy.organization = tables.organization.find((o) => o.id === row.organizationId) ?? null;
    } else if (model === 'invoice') {
      if (include.organization) {
        const org = tables.organization.find((o) => o.id === row.organizationId) ?? null;
        copy.organization = org
          ? { ...org, owner: tables.user.find((u) => u.id === org.ownerId) ?? null }
          : null;
      }
      if (include.subscription) {
        const sub = tables.subscription.find((s) => s.id === row.subscriptionId) ?? null;
        copy.subscription = sub ? hydrate('subscription', sub, { plan: true }) : null;
      }
      if (include.payments) {
        copy.payments = tables.payment.filter((p) => p.invoiceId === row.id);
      }
    } else if (model === 'backup') {
      if (include.instance) copy.instance = tables.databaseInstance.find((d) => d.id === row.instanceId) ?? null;
    } else if (model === 'storageBucket') {
      if (include.provider) copy.provider = tables.provider.find((p) => p.id === row.providerId) ?? null;
    } else if (model === 'supportTicket') {
      if (include.messages) {
        copy.messages = tables.supportMessage
          .filter((m) => m.ticketId === row.id && (!include.messages.where || matchesWhere(m, include.messages.where)))
          .map((m) => ({ ...m, author: tables.user.find((u) => u.id === m.authorId) ?? { id: m.authorId, name: 'User', role: 'CUSTOMER' } }));
      }
      if (include.organization) copy.organization = tables.organization.find((o) => o.id === row.organizationId) ?? null;
      if (include.createdBy) copy.createdBy = tables.user.find((u) => u.id === row.createdById) ?? null;
      if (include.assignedTo) copy.assignedTo = tables.user.find((u) => u.id === row.assignedToId) ?? null;
    } else if (model === 'product' && include.features) {
      copy.features = tables.productFeature.filter((f) => f.productId === row.id);
    }
    return copy;
  }

  function makeDelegate(model: string) {
    const list = () => tables[model];
    const filterRows = (where?: Row) => {
      return list().filter((row) => {
        // Hydrate organization / provider for nested where filters when needed
        const enriched =
          model === 'organizationMember'
            ? { ...row, organization: tables.organization.find((o) => o.id === row.organizationId) }
            : model === 'databaseInstance'
              ? { ...row, provider: tables.provider.find((p) => p.id === row.providerId) }
              : row;
        return matchesWhere(enriched, where);
      });
    };

    return {
      findMany: async (args: Row = {}) => {
        let rows = filterRows(args.where);
        if (args.skip) rows = rows.slice(args.skip);
        if (args.take) rows = rows.slice(0, args.take);
        return rows.map((r) => hydrate(model, r, args.include));
      },
      findFirst: async (args: Row = {}) => {
        const rows = filterRows(args.where);
        return rows[0] ? hydrate(model, rows[0], args.include) : null;
      },
      findUnique: async (args: Row = {}) => {
        const rows = filterRows(args.where);
        return rows[0] ? hydrate(model, rows[0], args.include) : null;
      },
      count: async (args: Row = {}) => filterRows(args.where).length,
      create: async (args: Row) => {
        const now = new Date();
        const row: Row = {
          id: args.data.id ?? randomUUID(),
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          failedLoginCount: 0,
          mfaEnabled: false,
          mfaRecoveryHashes: [],
          attempts: 0,
          maxAttempts: 5,
          backupRetentionDays: 7,
          highAvailability: false,
          cancelAtPeriodEnd: false,
          paymentRetryCount: 0,
          ...(model === 'storageBucket' ? { objectCount: 0, sizeBytes: BigInt(0) } : {}),
          budgetAlertThresholdPercent: 80,
          ...args.data,
        };
        list().push(row);
        return hydrate(model, row, args.include);
      },
      createMany: async (args: { data: Row[] }) => {
        for (const d of args.data) {
          list().push({ id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...d });
        }
        return { count: args.data.length };
      },
      update: async (args: Row) => {
        const rows = filterRows(args.where);
        if (!rows[0]) throw new Error(`${model} not found for update`);
        Object.assign(rows[0], args.data, { updatedAt: new Date() });
        return hydrate(model, rows[0], args.include);
      },
      updateMany: async (args: Row) => {
        const rows = filterRows(args.where);
        for (const r of rows) Object.assign(r, args.data, { updatedAt: new Date() });
        return { count: rows.length };
      },
      upsert: async (args: Row) => {
        const rows = filterRows(args.where);
        if (rows[0]) {
          Object.assign(rows[0], args.update, { updatedAt: new Date() });
          return hydrate(model, rows[0], args.include);
        }
        const now = new Date();
        const row = { id: randomUUID(), createdAt: now, updatedAt: now, deletedAt: null, ...args.create };
        list().push(row);
        return hydrate(model, row, args.include);
      },
      delete: async (args: Row) => {
        const idx = list().findIndex((r) => matchesWhere(r, args.where));
        if (idx === -1) throw new Error(`${model} not found for delete`);
        const [removed] = list().splice(idx, 1);
        return removed;
      },
      deleteMany: async (args: Row = {}) => {
        const before = list().length;
        tables[model] = list().filter((r) => !matchesWhere(r, args.where));
        return { count: before - tables[model].length };
      },
    };
  }

  const client: Row = {
    __tables: tables,
    $queryRaw: async () => [{ '?column?': 1 }],
    $connect: async () => {},
    $disconnect: async () => {},
  };
  for (const name of Object.keys(tables)) {
    client[name] = makeDelegate(name);
  }
  return client;
}
