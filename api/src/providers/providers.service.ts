import { HttpStatus, Injectable } from '@nestjs/common';
import type { ProviderPlanMapping } from '@cloudbase/shared';
import { PrismaService } from '../common/prisma.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';
import { AppError } from '../common/errors';

@Injectable()
export class ProvidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: ProviderRuntimeService,
  ) {}

  async listProviders() {
    const [providers, plans] = await Promise.all([
      this.prisma.provider.findMany({
        where: { isEnabled: true },
        include: { regions: { where: { isEnabled: true }, orderBy: { code: 'asc' } }, capabilities: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.subscriptionPlan.findMany({ where: { isActive: true } }),
    ]);

    const items = await Promise.all(
      providers.map(async (p) => {
        const availability = await this.runtime.computeAvailability(p);
        const caps = this.runtime.registry.has(p.code) ? this.runtime.registry.getCapabilities(p.code) : null;
        const tiers: Array<{ planCode: string; tier: string; engine?: string }> = [];
        for (const plan of plans) {
          const mappings = (plan.providerMappings as unknown as ProviderPlanMapping[]) ?? [];
          for (const m of mappings) {
            if (m.providerCode === p.code) {
              tiers.push({ planCode: plan.code, tier: m.providerTier, engine: m.engine });
            }
          }
        }
        return {
          id: p.id,
          code: p.code,
          name: p.name,
          kind: p.kind,
          isEnabled: p.isEnabled,
          availability,
          healthStatus: p.healthStatus,
          lastHealthCheckAt: p.lastHealthCheckAt,
          engines: caps?.engines ?? [],
          supportedProducts: p.supportedProducts,
          regions: p.regions.map((r) => ({ code: r.code, displayName: r.displayName })),
          capabilities: caps,
          tiers,
        };
      }),
    );

    return items.sort((a, b) => {
      if (a.code === 'orbit-cloud') return -1;
      if (b.code === 'orbit-cloud') return 1;
      if (a.isEnabled !== b.isEnabled) return a.isEnabled ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  async getProvider(code: string) {
    const all = await this.listProviders();
    const match = all.find((p) => p.code === code);
    if (!match) {
      throw new AppError('NOT_FOUND', `Provider "${code}" not found.`, HttpStatus.NOT_FOUND);
    }
    return match;
  }

  async listPublicProducts() {
    const [products, providers] = await Promise.all([
      this.prisma.product.findMany({
        where: { isActive: true },
        include: { features: { orderBy: { sortOrder: 'asc' } } },
        orderBy: { sortOrder: 'asc' },
      }),
      this.listProviders(),
    ]);
    const byCode = new Map(providers.map((p) => [p.code, p]));
    return products.map((prod) => {
      const backing = prod.providerCodes.map((c) => byCode.get(c)).filter(Boolean);
      const anyAvailable = backing.some((p) => p!.availability === 'AVAILABLE');
      return {
        code: prod.code,
        name: prod.name,
        tagline: prod.tagline,
        description: prod.description,
        providerCodes: prod.providerCodes,
        anyProviderAvailable: anyAvailable,
        features: prod.features.map((f) => {
          let available = true;
          let unavailableReason: string | undefined;
          if (f.requiredCapability && backing.length > 0) {
            const supportedByAny = backing.some((p) => {
              const c = p!.capabilities as Record<string, unknown> | null;
              return Boolean(c && c[f.requiredCapability!]);
            });
            if (!supportedByAny) {
              available = false;
              unavailableReason = 'Not supported by the currently linked providers.';
            }
          }
          return {
            label: f.label,
            description: f.description,
            available,
            ...(unavailableReason ? { unavailableReason } : {}),
          };
        }),
      };
    });
  }
}
