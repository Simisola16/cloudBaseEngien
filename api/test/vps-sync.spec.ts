jest.mock('web-push', () => ({
  setVapidDetails: jest.fn(),
  sendNotification: jest.fn(),
}));

import { VpsService } from '../src/vps/vps.service';

describe('VpsService Contabo region & IP sync', () => {
  function makeDeps(initialRows: any[], remoteInstances: any[]) {
    const updates: Array<{ where: any; data: any }> = [];
    const rowsById = new Map(initialRows.map((r) => [r.id, r]));

    const prisma: any = {
      vpsInstance: {
        findFirst: jest.fn(async ({ where }: any) => rowsById.get(where.id) ?? null),
        findMany: jest.fn(async () => Array.from(rowsById.values())),
        update: jest.fn(async ({ where, data }: any) => {
          updates.push({ where, data });
          const next = { ...rowsById.get(where.id), ...data };
          rowsById.set(where.id, next);
          return next;
        }),
      },
    };

    const remoteById = new Map(remoteInstances.map((r) => [r.instanceId, r]));
    const contabo: any = {
      isConfigured: true,
      getInstance: jest.fn(async (id: string) => remoteById.get(id)),
      listInstances: jest.fn(async () => remoteInstances),
    };

    const appConfig: any = {
      contabo,
      config: { isTest: true },
    };

    const service = new VpsService(
      prisma,
      appConfig,
      { log: jest.fn() } as any,
      { create: jest.fn(async () => {}) } as any,
      { sendVpsReadyEmail: jest.fn(async () => {}) } as any,
      {} as any,
    );

    return { service, prisma, contabo, updates };
  }

  const basePlan = {
    code: 'vps-pro-16',
    name: 'Cloud Pro 4',
    vcpu: 16,
    ramMb: 61440,
    diskGb: 1800,
    bandwidthGb: 750,
  };

  it('updates regionCode, regionName, and mainIp for ACTIVE instances when moved on Contabo', async () => {
    const row = {
      id: 'vps-1',
      organizationId: 'org-1',
      label: 'hfa',
      hostname: 'hfa',
      status: 'ACTIVE',
      statusMessage: 'Server is active and ready for connections.',
      plan: basePlan,
      organization: { id: 'org-1', name: 'Halal Food Authority', owner: { name: 'HFA', email: 'hfa@example.com' } },
      osCode: 'ubuntu-24.04',
      osName: 'Ubuntu 24.04 LTS x64',
      osFamily: 'LINUX',
      regionCode: 'EU',
      regionName: 'European Union (Germany)',
      contaboInstanceId: '203897619',
      mainIp: '109.123.243.11',
      adminUsername: 'administrator',
      connectPort: 22,
      priceCents: 8700,
      interval: 'MONTHLY',
      createdAt: new Date('2027-01-02T09:40:28Z'),
    };

    const { service, updates } = makeDeps(
      [row],
      [
        {
          instanceId: '203897619',
          displayName: 'vmi3897619',
          productId: 'V154',
          region: 'UK',
          regionName: 'United Kingdom',
          imageId: 'img-1',
          status: 'running',
          mainIp: '85.190.236.27',
          defaultUser: 'root',
        },
      ],
    );

    const res = await service.getOrgInstance('org-1', 'vps-1');
    expect(res.region).toEqual({ code: 'UK', name: 'United Kingdom (London)' });
    expect(res.mainIp).toBe('85.190.236.27');
    expect(updates).toHaveLength(1);
    expect(updates[0].data).toEqual({
      mainIp: '85.190.236.27',
      regionCode: 'UK',
      regionName: 'United Kingdom (London)',
    });

    // Subsequent list call matches synced state and performs zero DB writes
    const list = await service.listOrgInstances('org-1');
    expect(list[0].region).toEqual({ code: 'UK', name: 'United Kingdom (London)' });
    expect(list[0].mainIp).toBe('85.190.236.27');
    expect(updates).toHaveLength(1);
  });

  it('batch-syncs admin instances in one Contabo call without overwriting SUSPENDED status', async () => {
    const suspendedRow = {
      id: 'vps-susp',
      organizationId: 'org-1',
      label: 'suspended-node',
      hostname: 'suspended-node',
      status: 'SUSPENDED',
      statusMessage: 'Suspended by platform administrator.',
      plan: basePlan,
      organization: { id: 'org-1', name: 'HFA', owner: { name: 'HFA', email: 'hfa@example.com' } },
      osCode: 'ubuntu-24.04',
      osName: 'Ubuntu 24.04 LTS x64',
      osFamily: 'LINUX',
      regionCode: 'EU',
      regionName: 'European Union (Germany)',
      contaboInstanceId: '203897620',
      mainIp: '10.0.0.2',
      adminUsername: 'administrator',
      connectPort: 22,
      priceCents: 8700,
      interval: 'MONTHLY',
      createdAt: new Date('2027-01-02T09:40:28Z'),
    };

    const { service, updates, contabo } = makeDeps(
      [suspendedRow],
      [
        {
          instanceId: '203897620',
          displayName: 'vmi20',
          productId: 'V154',
          region: 'UK',
          regionName: 'United Kingdom',
          imageId: 'img-1',
          status: 'stopped',
          mainIp: '85.190.236.99',
          defaultUser: 'root',
        },
      ],
    );

    const adminList = await service.listAdminInstances();
    expect(contabo.listInstances).toHaveBeenCalledTimes(1);
    expect(adminList[0].status).toBe('SUSPENDED');
    expect(adminList[0].region).toEqual({ code: 'UK', name: 'United Kingdom (London)' });
    expect(adminList[0].mainIp).toBe('85.190.236.99');
    expect(updates[0].data.status).toBeUndefined();
  });
});
