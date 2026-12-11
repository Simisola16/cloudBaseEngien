import { PrismaClient } from '@prisma/client';

export * from '@prisma/client';

declare global {
  // eslint-disable-next-line no-var
  var __cloudbasePrisma: PrismaClient | undefined;
}

/** Shared PrismaClient singleton (reused across hot reloads in development). */
export function getPrismaClient(): PrismaClient {
  if (!globalThis.__cloudbasePrisma) {
    globalThis.__cloudbasePrisma = new PrismaClient({
      log: process.env.PRISMA_LOG_QUERIES === 'true' ? ['query', 'warn', 'error'] : ['warn', 'error'],
    });
  }
  return globalThis.__cloudbasePrisma;
}

export { PrismaClient };
