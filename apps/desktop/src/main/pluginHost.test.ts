import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

// The module under test imports Electron for the runtime manager; the security
// helpers are pure, so a stub is enough and nothing here starts a window.
vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { on: () => undefined },
  session: { fromPartition: () => ({}) },
  BrowserWindow: class {},
}));

const {
  assertAllowedPluginHttpsUrl,
  assertSafePluginDns,
  isAllowedPluginHostRequest,
  isPrivateIpAddress,
  performRestrictedHttpsRequest,
  pluginHostUrlFrom,
} = await import('./pluginHost');

const PUBLIC_LOOKUP = async (): Promise<Array<{ address: string; family: number }>> => [
  { address: '93.184.216.34', family: 4 },
];

describe('isPrivateIpAddress', () => {
  it('flags loopback, private and reserved IPv4 ranges', () => {
    for (const address of [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '10.255.255.255',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '169.254.1.1',
      '0.0.0.0',
      '0.1.2.3',
      '100.64.0.1',
      '100.127.255.255',
      '198.18.0.1',
      '224.0.0.1',
      '239.255.255.255',
      '255.255.255.255',
    ]) {
      expect(isPrivateIpAddress(address), address).toBe(true);
    }
  });

  it('accepts public IPv4 addresses', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1']) {
      expect(isPrivateIpAddress(address), address).toBe(false);
    }
  });

  it('flags loopback, link-local and unique-local IPv6 addresses', () => {
    for (const address of [
      '::1',
      '::',
      'fe80::1',
      'fe80::dead:beef',
      'fc00::1',
      'fd12:3456:789a::1',
      'ff02::1',
      '2001:db8::1',
    ]) {
      expect(isPrivateIpAddress(address), address).toBe(true);
    }
  });

  it('checks the IPv4 address embedded in a mapped IPv6 address', () => {
    expect(isPrivateIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('::ffff:10.0.0.5')).toBe(true);
    expect(isPrivateIpAddress('::ffff:8.8.8.8')).toBe(false);
  });

  it('accepts public IPv6 addresses', () => {
    expect(isPrivateIpAddress('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateIpAddress('2a00:1450:4001:80f::200e')).toBe(false);
  });

  it('treats unparseable addresses as unsafe', () => {
    expect(isPrivateIpAddress('')).toBe(true);
    expect(isPrivateIpAddress('not-an-address')).toBe(true);
    expect(isPrivateIpAddress('256.1.1.1')).toBe(true);
  });
});

describe('assertAllowedPluginHttpsUrl', () => {
  const allowed = ['api.example.com', 'data.example.org'];

  it('returns the URL when the host is approved', () => {
    const url = assertAllowedPluginHttpsUrl('https://api.example.com/v1/items?q=1', allowed);
    expect(url.href).toBe('https://api.example.com/v1/items?q=1');
  });

  it('refuses plain http', () => {
    expect(() => assertAllowedPluginHttpsUrl('http://api.example.com/', allowed)).toThrowError(
      /only use https/,
    );
  });

  it('refuses a host the user did not approve', () => {
    expect(() => assertAllowedPluginHttpsUrl('https://evil.example.net/', allowed)).toThrowError(
      /not allowed for this plugin/,
    );
  });

  it('does not treat an allowlist entry as a wildcard', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://api.example.com/', ['*.example.com']),
    ).toThrowError(/not allowed for this plugin/);
  });

  it('refuses a non-default port', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://api.example.com:8443/', allowed),
    ).toThrowError(/Port 8443/);
  });

  it('refuses credentials in the URL', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://user:secret@api.example.com/', allowed),
    ).toThrowError(/Credentials/);
  });

  it('refuses an IP literal even when it is listed', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://93.184.216.34/', ['93.184.216.34']),
    ).toThrowError(/not a public address/);
    expect(() => assertAllowedPluginHttpsUrl('https://[::1]/', ['[::1]'])).toThrowError(
      /not a public address/,
    );
  });

  it('refuses localhost', () => {
    expect(() => assertAllowedPluginHttpsUrl('https://localhost/', ['localhost'])).toThrowError(
      /not a public address/,
    );
  });

  it('reports a stable error code', () => {
    let caught: unknown;
    try {
      assertAllowedPluginHttpsUrl('ftp://api.example.com/', allowed);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'plugin_net_denied' });
  });
});

describe('assertSafePluginDns', () => {
  it('accepts a name that resolves to a public address', async () => {
    await expect(assertSafePluginDns('api.example.com', PUBLIC_LOOKUP)).resolves.toBeUndefined();
  });

  it('refuses a name that resolves to loopback', async () => {
    const lookup = async (): Promise<Array<{ address: string; family: number }>> => [
      { address: '127.0.0.1', family: 4 },
    ];
    await expect(assertSafePluginDns('api.example.com', lookup)).rejects.toMatchObject({
      code: 'plugin_net_denied',
    });
  });

  it('refuses a name with one private answer among public ones', async () => {
    const lookup = async (): Promise<Array<{ address: string; family: number }>> => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    await expect(assertSafePluginDns('api.example.com', lookup)).rejects.toThrowError(
      /private address 10\.0\.0\.5/,
    );
  });

  it('refuses an empty answer and a failed lookup', async () => {
    await expect(assertSafePluginDns('api.example.com', async () => [])).rejects.toMatchObject({
      code: 'plugin_net_denied',
    });
    await expect(
      assertSafePluginDns('api.example.com', async () => {
        throw new Error('ENOTFOUND');
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_denied' });
  });
});

describe('performRestrictedHttpsRequest', () => {
  const allowedHosts = ['api.example.com'];

  it('performs the request and returns status and text', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-length': '11' },
        }),
    );

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/v1/items',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
      }),
    ).resolves.toEqual({ status: 200, text: '{"ok":true}' });

    const call = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('https://api.example.com/v1/items');
    expect(call[1].redirect).toBe('manual');
  });

  it('refuses a redirect instead of following it', async () => {
    const fetchImpl = async (): Promise<Response> =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example.net/' } });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_denied' });
  });

  it('refuses a body larger than the cap', async () => {
    const fetchImpl = async (): Promise<Response> =>
      new Response('x'.repeat(64), { status: 200, headers: { 'content-length': '64' } });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
        maxBytes: 16,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_too_large' });
  });

  it('refuses a body that grows past the cap when no length is declared', async () => {
    const fetchImpl = async (): Promise<Response> => new Response('y'.repeat(64), { status: 200 });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
        maxBytes: 16,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_too_large' });
  });

  it('aborts when the plugin stops', async () => {
    const fetchImpl = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const controller = new AbortController();
    const pending = performRestrictedHttpsRequest({
      url: 'https://api.example.com/',
      allowedHosts,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookupFn: PUBLIC_LOOKUP,
      signal: controller.signal,
    });
    // Let the URL and DNS checks settle so the request is in flight.
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'plugin_net_aborted' });
  });

  it('times out a hanging request', async () => {
    const fetchImpl = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
        timeoutMs: 5,
      }),
    ).rejects.toMatchObject({ code: 'plugin_timeout' });
  });

  it('checks the URL and the resolved address before any request', async () => {
    const fetchImpl = vi.fn(async () => new Response(''));
    const privateLookup = async (): Promise<Array<{ address: string; family: number }>> => [
      { address: '192.168.1.10', family: 4 },
    ];

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: privateLookup,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_denied' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('plugin host document', () => {
  const rendererDir = path.resolve('out', 'renderer');
  const packagedHost = pluginHostUrlFrom({
    rendererFile: path.join(rendererDir, 'pluginHost.html'),
  });
  const devHost = pluginHostUrlFrom({
    devUrl: 'http://localhost:5173',
    rendererFile: path.join(rendererDir, 'pluginHost.html'),
  });

  it('resolves the packaged document next to the renderer entry', () => {
    expect(packagedHost.href).toBe(pathToFileURL(path.join(rendererDir, 'pluginHost.html')).href);
  });

  it('resolves the dev server document', () => {
    expect(devHost.href).toBe('http://localhost:5173/pluginHost.html');
  });

  it('allows only the host document and its own scripts', () => {
    const script = new URL('./assets/pluginHostRunner-abc123.js', packagedHost).href;
    expect(
      isAllowedPluginHostRequest(
        { url: packagedHost.href, resourceType: 'mainFrame' },
        packagedHost,
      ),
    ).toBe(true);
    expect(isAllowedPluginHostRequest({ url: script, resourceType: 'script' }, packagedHost)).toBe(
      true,
    );
    expect(
      isAllowedPluginHostRequest(
        { url: 'https://evil.example.net/x.js', resourceType: 'script' },
        packagedHost,
      ),
    ).toBe(false);
    expect(isAllowedPluginHostRequest({ url: script, resourceType: 'xhr' }, packagedHost)).toBe(
      false,
    );
    expect(
      isAllowedPluginHostRequest(
        {
          url: pathToFileURL(path.resolve('out', 'renderer', 'index.html')).href,
          resourceType: 'mainFrame',
        },
        packagedHost,
      ),
    ).toBe(false);
  });

  it('allows same-origin module requests from the dev server', () => {
    expect(
      isAllowedPluginHostRequest(
        { url: 'http://localhost:5173/src/pluginHostRunner.ts', resourceType: 'script' },
        devHost,
      ),
    ).toBe(true);
    expect(
      isAllowedPluginHostRequest(
        { url: 'http://localhost:9999/src/pluginHostRunner.ts', resourceType: 'script' },
        devHost,
      ),
    ).toBe(false);
  });
});
