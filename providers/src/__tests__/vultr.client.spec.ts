import { VultrApiError, VultrClient } from '../adapters/vultr.client';

function mockResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body !== undefined ? JSON.stringify(body) : ''),
  } as unknown as Response;
}

describe('VultrClient', () => {
  it('reports unconfigured honestly and refuses requests when apiKey is missing', async () => {
    const client = new VultrClient({ apiKey: '' });
    expect(client.isConfigured).toBe(false);
    await expect(client.getAccount()).rejects.toThrow(VultrApiError);
  });

  it('fetches account summary, resolves OS IDs, creates, controls, reinstalls, and deletes instances', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const fetchFn = jest.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith('/account')) {
        return mockResponse(200, { account: { name: 'Orbit Ops', email: 'ops@example.com', balance: -25.5, pending_charges: 4.25 } });
      }
      if (url.includes('/os?per_page=200')) {
        return mockResponse(200, {
          os: [
            { id: 2284, name: 'Ubuntu 24.04 LTS x64', arch: 'x64', family: 'ubuntu' },
            { id: 477, name: 'Windows 2022 Standard x64', arch: 'x64', family: 'windows' },
          ],
        });
      }
      if (url.endsWith('/instances') && method === 'POST') {
        return mockResponse(202, {
          instance: {
            id: 'v_inst_123',
            os: 'Ubuntu 24.04 LTS x64',
            ram: 4096,
            disk: 80,
            main_ip: '0.0.0.0',
            vcpu_count: 2,
            region: 'ewr',
            plan: 'vc2-2c-4gb',
            status: 'pending',
            power_status: 'running',
            server_status: 'installingbooting',
            label: body.label,
            hostname: body.hostname,
            default_password: 'S3cure!TestPassword',
            os_id: body.os_id,
          },
        });
      }
      if (url.endsWith('/instances/v_inst_123') && method === 'GET') {
        return mockResponse(200, {
          instance: {
            id: 'v_inst_123',
            os: 'Ubuntu 24.04 LTS x64',
            ram: 4096,
            disk: 80,
            main_ip: '203.0.113.42',
            vcpu_count: 2,
            region: 'ewr',
            plan: 'vc2-2c-4gb',
            status: 'active',
            power_status: 'running',
            server_status: 'ok',
            label: 'prod-web',
            hostname: 'prod-web',
            os_id: 2284,
          },
        });
      }
      if (url.endsWith('/reinstall') && method === 'POST') {
        return mockResponse(200, {
          instance: {
            id: 'v_inst_123',
            status: 'active',
            power_status: 'running',
            server_status: 'installingbooting',
            main_ip: '203.0.113.42',
            default_password: 'NewReinstallPassword!',
          },
        });
      }
      return mockResponse(204);
    });

    const client = new VultrClient({ apiKey: 'test-vultr-token', fetchFn: fetchFn as unknown as typeof fetch });
    expect(client.isConfigured).toBe(true);

    const account = await client.getAccount();
    expect(account.balanceCents).toBe(-2550);
    expect(account.pendingChargesCents).toBe(425);

    const resolvedWin = await client.resolveOsId('windows-2022');
    expect(resolvedWin.vultrOsId).toBe(477);
    expect(resolvedWin.os.family).toBe('WINDOWS');

    const created = await client.createInstance({
      region: 'ewr',
      plan: 'vc2-2c-4gb',
      osId: 2284,
      label: 'prod-web',
      hostname: 'prod-web',
    });
    expect(created.id).toBe('v_inst_123');
    expect(created.mainIp).toBeNull(); // 0.0.0.0 normalized to null
    expect(created.defaultPassword).toBe('S3cure!TestPassword');

    const polled = await client.getInstance('v_inst_123');
    expect(polled.mainIp).toBe('203.0.113.42');
    expect(polled.serverStatus).toBe('ok');

    await client.haltInstance('v_inst_123');
    await client.startInstance('v_inst_123');
    await client.rebootInstance('v_inst_123');
    const reinstalled = await client.reinstallInstance('v_inst_123', 'prod-web');
    expect(reinstalled.defaultPassword).toBe('NewReinstallPassword!');

    await client.deleteInstance('v_inst_123');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/instances/v_inst_123'))).toBe(true);
  });

  it('treats 404 on deleteInstance as idempotent success', async () => {
    const fetchFn = jest.fn(async () => mockResponse(404, { error: 'Instance not found' }));
    const client = new VultrClient({ apiKey: 'test-vultr-token', fetchFn: fetchFn as unknown as typeof fetch });
    await expect(client.deleteInstance('missing-id')).resolves.toBeUndefined();
  });
});
