import {
  ContaboApiError,
  ContaboClient,
  mapPlanToContaboProductId,
  mapRegionToContabo,
  resolveCatalogRegionFromContabo,
  sanitizeContaboDisplayName,
  validateVpsRootPassword,
  validateVpsUsername,
} from '../adapters/contabo.client';

function mockResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body !== undefined ? JSON.stringify(body) : ''),
  } as unknown as Response;
}

describe('ContaboClient', () => {
  it('reports unconfigured honestly when credentials are missing', async () => {
    const client = new ContaboClient({});
    expect(client.isConfigured).toBe(false);
    await expect(client.testConnection()).rejects.toThrow(ContaboApiError);
  });

  it('maps regions and product IDs cleanly', () => {
    expect(mapRegionToContabo('US-central')).toBe('US-central');
    expect(mapRegionToContabo('ewr')).toBe('US-east');
    expect(mapRegionToContabo('lhr')).toBe('UK');
    expect(mapRegionToContabo('EU')).toBe('EU');

    expect(resolveCatalogRegionFromContabo('UK', 'United Kingdom')).toEqual({
      code: 'UK',
      name: 'United Kingdom (London)',
    });
    expect(resolveCatalogRegionFromContabo('IND', 'Asia (India)')).toEqual({
      code: 'IND',
      name: 'Asia (India)',
    });

    expect(mapPlanToContaboProductId('V154')).toBe('V154');
    expect(mapPlanToContaboProductId('vc2-4c-8gb')).toBe('V153');
    expect(mapPlanToContaboProductId('vc2-16c-64gb')).toBe('V157');
  });

  it('authenticates via OAuth2, resolves OS images, creates secret + instance, runs power actions, reinstalls, and cancels', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const fetchFn = jest.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body =
        init?.body && typeof init.body === 'string' && init.body.startsWith('{')
          ? JSON.parse(init.body)
          : init?.body;
      calls.push({ url, method, body });

      if (url.includes('openid-connect/token')) {
        return mockResponse(200, { access_token: 'ctb-access-token', expires_in: 300 });
      }
      if (url.includes('/compute/instances?size=1')) {
        return mockResponse(200, { data: [], _pagination: { totalElements: 2 } });
      }
      if (url.includes('/compute/images')) {
        return mockResponse(200, {
          data: [
            { imageId: 'img-ubuntu-24', name: 'Ubuntu 24.04 LTS', osType: 'Linux', version: '24.04', standardImage: true },
            { imageId: 'img-win-2022', name: 'Windows Server 2022 Standard', osType: 'Windows', version: '2022', standardImage: true },
          ],
        });
      }
      if (url.endsWith('/secrets') && method === 'POST') {
        return mockResponse(201, { data: [{ secretId: 9001 }] });
      }
      if (url.endsWith('/compute/instances') && method === 'POST') {
        return mockResponse(201, {
          data: [
            {
              instanceId: 123456,
              displayName: body.displayName,
              productId: body.productId,
              region: body.region,
              imageId: body.imageId,
              status: 'provisioning',
              ipConfig: { v4: { ip: '198.51.100.77' } },
              defaultUser: body.defaultUser,
            },
          ],
        });
      }
      if (url.endsWith('/compute/instances/123456') && method === 'GET') {
        return mockResponse(200, {
          data: [
            {
              instanceId: 123456,
              displayName: 'prod-ctb',
              productId: 'V154',
              region: 'EU',
              imageId: 'img-ubuntu-24',
              status: 'running',
              ipConfig: { v4: { ip: '198.51.100.77' } },
              defaultUser: 'root',
            },
          ],
        });
      }
      if (url.endsWith('/compute/instances/123456') && method === 'PUT') {
        return mockResponse(200, {
          data: [
            {
              instanceId: 123456,
              status: 'installing',
              ipConfig: { v4: { ip: '198.51.100.77' } },
              defaultUser: 'root',
            },
          ],
        });
      }
      return mockResponse(200, { data: [] });
    });

    const client = new ContaboClient({
      clientId: 'cid',
      clientSecret: 'csec',
      apiUser: 'ops@example.com',
      apiPassword: 'apipassword',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(client.isConfigured).toBe(true);
    const conn = await client.testConnection();
    expect(conn.totalInstances).toBe(2);

    const img = await client.resolveImageId('windows-2022');
    expect(img.imageId).toBe('img-win-2022');

    const created = await client.createInstance({
      region: 'EU',
      productId: 'V154',
      imageId: 'img-ubuntu-24',
      displayName: 'prod-ctb',
      hostname: 'client-web-01',
      osFamily: 'LINUX',
    });
    expect(created.instanceId).toBe('123456');
    expect(created.mainIp).toBe('198.51.100.77');
    expect(created.defaultUser).toBe('admin');
    expect(created.generatedPassword && created.generatedPassword.length >= 16).toBe(true);
    const createCall = calls.find((c) => c.url.endsWith('/compute/instances') && c.method === 'POST');
    expect(createCall?.body?.defaultUser).toBe('admin');
    expect(createCall?.body?.userData).toContain('Database Orbit Cloud');
    expect(createCall?.body?.userData).toContain('hostname: client-web-01');
    expect(createCall?.body?.userData).toContain('PasswordAuthentication yes');
    expect(createCall?.body?.userData).toContain('/etc/motd');

    const polled = await client.getInstance('123456');
    expect(polled.status).toBe('running');

    await client.stopInstance('123456');
    await client.startInstance('123456');
    await client.restartInstance('123456');

    const reinstalled = await client.reinstallInstance({
      instanceId: '123456',
      imageId: 'img-ubuntu-24',
      osFamily: 'LINUX',
      adminUsername: 'devops_user',
      rootPassword: 'MyCustom!Password99',
    });
    expect(reinstalled.generatedPassword).toBe('MyCustom!Password99');
    expect(reinstalled.defaultUser).toBe('devops_user');
    const reinstallCall = calls.find((c) => c.url.endsWith('/compute/instances/123456') && c.method === 'PUT');
    expect(reinstallCall?.body?.defaultUser).toBe('root');
    expect(reinstallCall?.body?.userData).toContain('useradd -m -s /bin/bash devops_user');
    const lastSecretCall = [...calls].reverse().find((c) => c.url.endsWith('/secrets') && c.method === 'POST');
    expect(lastSecretCall?.body?.value).toBe('MyCustom!Password99');

    expect(validateVpsRootPassword('short')).toContain('at least 10');
    expect(validateVpsRootPassword('MyCustom!Password99')).toBeNull();
    expect(validateVpsUsername('admin')).toBeNull();
    expect(validateVpsUsername('administrator')).toBeNull();
    expect(validateVpsUsername('devops_user')).toBeNull();
    expect(validateVpsUsername('1bad')).toContain('start with a letter');

    await client.cancelInstance('123456');
    expect(calls.some((c) => c.url.endsWith('/compute/instances/123456/cancel') && c.method === 'POST')).toBe(true);
  });

  it('selects clean base OS images over cPanel/Plesk/CUDA add-on images when Contabo lists paid add-ons first', async () => {
    const fetchFn = jest.fn(async (input: any) => {
      const url = String(input);
      if (url.includes('openid-connect/token')) {
        return mockResponse(200, { access_token: 'ctb-token', expires_in: 300 });
      }
      if (url.includes('/compute/images')) {
        return mockResponse(200, {
          data: [
            { imageId: 'paid-u24-cpanel', name: 'ubuntu-24.04-cpanel', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'paid-u24-plesk', name: 'ubuntu-24.04-plesk', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'paid-u24-cuda', name: 'ubuntu-24.04-cuda', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'paid-win25-plesk', name: 'windows-server-2025-se-plesk', osType: 'Windows', version: '', standardImage: true },
            { imageId: 'paid-win22-plesk', name: 'windows-server-2022-se-plesk', osType: 'Windows', version: '', standardImage: true },
            { imageId: 'paid-deb12-plesk', name: 'debian-12-plesk', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'clean-u24', name: 'ubuntu-24.04', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'clean-u22', name: 'ubuntu-22.04', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'clean-deb12', name: 'debian-12', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'clean-rocky9', name: 'rockylinux-9', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'clean-alma9', name: 'almalinux-9', osType: 'Linux', version: '', standardImage: true },
            { imageId: 'clean-win22', name: 'windows-server-2022-se', osType: 'Windows', version: '', standardImage: true },
            { imageId: 'clean-win25', name: 'windows-server-2025-se', osType: 'Windows', version: '', standardImage: true },
          ],
        });
      }
      return mockResponse(200, { data: [] });
    });

    const client = new ContaboClient({
      clientId: 'cid',
      clientSecret: 'csec',
      apiUser: 'ops@example.com',
      apiPassword: 'apipassword',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect((await client.resolveImageId('ubuntu-24.04')).imageId).toBe('clean-u24');
    expect((await client.resolveImageId('ubuntu-22.04')).imageId).toBe('clean-u22');
    expect((await client.resolveImageId('debian-12')).imageId).toBe('clean-deb12');
    expect((await client.resolveImageId('rocky-9')).imageId).toBe('clean-rocky9');
    expect((await client.resolveImageId('alma-9')).imageId).toBe('clean-alma9');
    expect((await client.resolveImageId('windows-2022')).imageId).toBe('clean-win22');
    expect((await client.resolveImageId('windows-2025')).imageId).toBe('clean-win25');
  });

  it('lists all remote instances with regionName and updated IP', async () => {
    const fetchFn = jest.fn(async (input: any) => {
      const url = String(input);
      if (url.includes('openid-connect/token')) {
        return mockResponse(200, { access_token: 'ctb-token', expires_in: 300 });
      }
      if (url.includes('/compute/instances?size=100&page=1')) {
        return mockResponse(200, {
          _pagination: { totalPages: 1 },
          data: [
            {
              instanceId: 203897619,
              name: 'vmi3897619',
              productId: 'V154',
              region: 'UK',
              regionName: 'United Kingdom',
              imageId: 'img-ubuntu-24',
              status: 'running',
              ipConfig: { v4: { ip: '85.190.236.27' } },
              defaultUser: 'root',
            },
          ],
        });
      }
      return mockResponse(200, { data: [] });
    });

    const client = new ContaboClient({
      clientId: 'cid',
      clientSecret: 'csec',
      apiUser: 'ops@example.com',
      apiPassword: 'apipassword',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const instances = await client.listInstances();
    expect(instances).toHaveLength(1);
    expect(instances[0]).toMatchObject({
      instanceId: '203897619',
      region: 'UK',
      regionName: 'United Kingdom',
      mainIp: '85.190.236.27',
      status: 'running',
    });
  });

  it('sanitizes disallowed characters in Contabo displayName and surfaces array 400 error details', async () => {
    expect(sanitizeContaboDisplayName('do-nyzrrqku-IFRS/QR-CODE')).toBe('do-nyzrrqku-IFRS-QR-CODE');
    expect(sanitizeContaboDisplayName('do-12345678-Cloud Core 4 (UK)')).toBe('do-12345678-Cloud Core 4 -UK');

    const sentBodies: any[] = [];
    const fetchFn = jest.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('openid-connect/token')) {
        return mockResponse(200, { access_token: 'ctb-token', expires_in: 300 });
      }
      if (url.endsWith('/secrets')) {
        return mockResponse(201, { data: [{ secretId: 777 }] });
      }
      if (url.endsWith('/compute/instances') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body));
        sentBodies.push(parsed);
        if (parsed.displayName === 'trigger-400') {
          return mockResponse(400, {
            statusCode: 400,
            message: ['Only numbers, letters, spaces and - allowed.'],
          });
        }
        return mockResponse(201, {
          data: [
            {
              instanceId: 999888,
              displayName: parsed.displayName,
              productId: parsed.productId,
              region: 'UK',
              imageId: parsed.imageId,
              status: 'running',
              ipConfig: { v4: { ip: '85.190.236.50' } },
              defaultUser: 'admin',
            },
          ],
        });
      }
      return mockResponse(200, { data: [] });
    });

    const client = new ContaboClient({
      clientId: 'cid',
      clientSecret: 'csec',
      apiUser: 'ops@example.com',
      apiPassword: 'apipassword',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const created = await client.createInstance({
      region: 'UK',
      productId: 'V154',
      imageId: 'img-ubuntu-24',
      displayName: 'do-nyzrrqku-IFRS/QR-CODE',
      hostname: 'ifrs-qr-code',
      osFamily: 'LINUX',
    });
    expect(sentBodies[0].displayName).toBe('do-nyzrrqku-IFRS-QR-CODE');
    expect(created.defaultUser).toBe('admin');

    await expect(
      client.createInstance({
        region: 'UK',
        productId: 'V154',
        imageId: 'img-ubuntu-24',
        displayName: 'trigger-400',
        osFamily: 'LINUX',
      }),
    ).rejects.toThrow('Only numbers, letters, spaces and - allowed.');
  });
});
