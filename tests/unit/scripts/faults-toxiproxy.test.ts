import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createToxiproxy } from '../../../scripts/faults/toxiproxy.ts';

type Call = { method: string; url: string; path: string; body: unknown };

function fakeResponse(status: number, json?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
  } as unknown as Response;
}

function fakeFetch(handler: (method: string, path: string, body: unknown) => Response) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const path = new URL(String(url)).pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url: String(url), path, body });
    return handler(method, path, body);
  }) as unknown as typeof globalThis.fetch;
  return { fn, calls };
}

it('toxiproxy client sends the expected requests', async () => {
  const { fn, calls } = fakeFetch((method, path) => {
    if (method === 'GET' && path === '/proxies/dynamodb') return fakeResponse(404);
    if (method === 'POST' && path === '/proxies') return fakeResponse(201, {});
    if (method === 'POST' && path === '/proxies/dynamodb/toxics') return fakeResponse(200, {});
    if (method === 'GET' && path === '/proxies/dynamodb/toxics') return fakeResponse(200, [{ name: 'latency' }, { name: 'down' }]);
    if (method === 'DELETE') return fakeResponse(204);
    if (method === 'POST' && path === '/reset') return fakeResponse(204);
    return fakeResponse(500);
  });
  const client = createToxiproxy({ fetch: fn });

  await expect(client.ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).resolves.toBeUndefined();
  await expect(client.addToxic('dynamodb', { name: 'latency', type: 'latency', attributes: { latency: 1000 } })).resolves.toBeUndefined();
  await expect(client.removeToxics('dynamodb')).resolves.toBeUndefined();
  await expect(client.reset()).resolves.toBeUndefined();

  expect(calls).toEqual([
    { method: 'GET', url: 'http://127.0.0.1:8474/proxies/dynamodb', path: '/proxies/dynamodb', body: undefined },
    {
      method: 'POST',
      url: 'http://127.0.0.1:8474/proxies',
      path: '/proxies',
      body: { name: 'dynamodb', listen: '0.0.0.0:4568', upstream: 'floci:4566', enabled: true },
    },
    {
      method: 'POST',
      url: 'http://127.0.0.1:8474/proxies/dynamodb/toxics',
      path: '/proxies/dynamodb/toxics',
      body: { name: 'latency', type: 'latency', attributes: { latency: 1000 } },
    },
    { method: 'GET', url: 'http://127.0.0.1:8474/proxies/dynamodb/toxics', path: '/proxies/dynamodb/toxics', body: undefined },
    // Two toxics listed, two removed.
    { method: 'DELETE', url: 'http://127.0.0.1:8474/proxies/dynamodb/toxics/latency', path: '/proxies/dynamodb/toxics/latency', body: undefined },
    { method: 'DELETE', url: 'http://127.0.0.1:8474/proxies/dynamodb/toxics/down', path: '/proxies/dynamodb/toxics/down', body: undefined },
    { method: 'POST', url: 'http://127.0.0.1:8474/reset', path: '/reset', body: undefined },
  ]);

  // Custom base URL goes through verbatim.
  const custom = fakeFetch(() => fakeResponse(204));
  await createToxiproxy({ baseUrl: 'http://proxy.test:9999', fetch: custom.fn }).reset();
  expect(custom.calls[0]?.url).toBe('http://proxy.test:9999/reset');

  // No options at all: default base URL and globalThis.fetch.
  const stub = fakeFetch(() => fakeResponse(204));
  vi.stubGlobal('fetch', stub.fn);
  try {
    await createToxiproxy().reset();
    expect(stub.calls[0]?.url).toBe('http://127.0.0.1:8474/reset');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('toxiproxy client handles conflicts and errors', async () => {
  // Repeat call with the same upstream is a no-op, even when the listen is reported back as [::].
  const idem = fakeFetch((method, path) => {
    if (method === 'GET' && path === '/proxies/dynamodb') return fakeResponse(200, { name: 'dynamodb', listen: '[::]:4568', upstream: 'floci:4566' });
    return fakeResponse(500);
  });
  const idemClient = createToxiproxy({ fetch: idem.fn });
  await expect(idemClient.ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).resolves.toBeUndefined();
  await expect(idemClient.ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).resolves.toBeUndefined();
  expect(idem.calls).toHaveLength(2);
  expect(idem.calls.every((c) => c.method === 'GET')).toBe(true); // never created again

  // An existing proxy with a different upstream is a conflict.
  const conflict = fakeFetch(() => fakeResponse(200, { name: 'dynamodb', listen: '[::]:4568', upstream: 'other:9999' }));
  const conflictClient = createToxiproxy({ fetch: conflict.fn });
  await expect(conflictClient.ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).rejects.toThrow(/other:9999.*floci:4566|floci:4566.*other:9999/);
  expect(conflict.calls).toHaveLength(1); // only the GET, no create

  // A duplicate toxic (409) throws a message saying it is already active.
  const dup = fakeFetch((method, path) => (method === 'POST' && path === '/proxies/dynamodb/toxics' ? fakeResponse(409) : fakeResponse(500)));
  await expect(createToxiproxy({ fetch: dup.fn }).addToxic('dynamodb', { name: 'latency', type: 'latency' })).rejects.toThrow(/already active/);

  // A failed HTTP answer on each call site throws with the method, the path and the status.
  const getProxyFails = fakeFetch(() => fakeResponse(500));
  await expect(createToxiproxy({ fetch: getProxyFails.fn }).ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).rejects.toThrow(/GET \/proxies\/dynamodb -> 500/);

  const postProxyFails = fakeFetch((method) => (method === 'GET' ? fakeResponse(404) : fakeResponse(500)));
  await expect(createToxiproxy({ fetch: postProxyFails.fn }).ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).rejects.toThrow(/POST \/proxies -> 500/);

  const postToxicFails = fakeFetch(() => fakeResponse(500));
  await expect(createToxiproxy({ fetch: postToxicFails.fn }).addToxic('dynamodb', { name: 'latency', type: 'latency' })).rejects.toThrow(/POST \/proxies\/dynamodb\/toxics -> 500/);

  const listToxicsFails = fakeFetch(() => fakeResponse(500));
  await expect(createToxiproxy({ fetch: listToxicsFails.fn }).removeToxics('dynamodb')).rejects.toThrow(/GET \/proxies\/dynamodb\/toxics -> 500/);

  const deleteToxicFails = fakeFetch((method) => (method === 'GET' ? fakeResponse(200, [{ name: 'latency' }]) : fakeResponse(500)));
  await expect(createToxiproxy({ fetch: deleteToxicFails.fn }).removeToxics('dynamodb')).rejects.toThrow(/DELETE \/proxies\/dynamodb\/toxics\/latency -> 500/);

  const resetFails = fakeFetch(() => fakeResponse(500));
  await expect(createToxiproxy({ fetch: resetFails.fn }).reset()).rejects.toThrow(/POST \/reset -> 500/);

  // A request that gets no answer (a rejected fetch) throws with the method, the path and the cause's message.
  const rejecting = (async () => {
    throw new Error('ECONNREFUSED');
  }) as unknown as typeof globalThis.fetch;
  await expect(createToxiproxy({ fetch: rejecting }).reset()).rejects.toThrow(/POST \/reset.*ECONNREFUSED/);
});

it('compose declares toxiproxy behind the faults profile', () => {
  const compose = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
  const makefile = readFileSync(new URL('../../../Makefile', import.meta.url), 'utf8');

  const flociStart = compose.indexOf('  floci:');
  const toxiproxyStart = compose.indexOf('  toxiproxy:');
  expect(flociStart).toBeGreaterThanOrEqual(0);
  expect(toxiproxyStart).toBeGreaterThan(flociStart);

  // The floci service block is byte-for-byte what it was, so nothing was added to it.
  const flociBlock = compose.slice(flociStart, toxiproxyStart).trimEnd();
  expect(flociBlock).toBe(
    [
      '  floci:',
      '    image: floci/floci:2.4.0',
      '    ports:',
      '      - "127.0.0.1:4567:4566"',
      '    environment:',
      '      FLOCI_BASE_URL: http://localhost:4567',
      '      FLOCI_STORAGE_MODE: memory',
      '    volumes:',
      '      - /var/run/docker.sock:/var/run/docker.sock',
    ].join('\n'),
  );

  // The toxiproxy service is the last block and carries only image, profile and the two ports.
  const toxiproxyBlock = compose.slice(toxiproxyStart).trimEnd();
  expect(toxiproxyBlock).toBe(
    [
      '  toxiproxy:',
      '    image: ghcr.io/shopify/toxiproxy:2.12.0',
      '    profiles:',
      '      - faults',
      '    ports:',
      '      - "127.0.0.1:8474:8474"',
      '      - "127.0.0.1:4568:4568"',
    ].join('\n'),
  );

  // The Makefile `up` target is unchanged: it still brings up only floci (no toxiproxy line added).
  const upRecipe = makefile.slice(makefile.indexOf('\nup:\n') + 1);
  const upBlock = upRecipe.slice(0, upRecipe.indexOf('\n\n')).trimEnd();
  expect(upBlock).toBe(
    [
      'up:',
      '\t$(if $(filter 1,$(LOCATION)),@$(LOCATION_SCRIPT) env)',
      '\tdocker compose up -d --wait floci',
      '\t$(MAKE) deploy',
      '\t$(MAKE) seed',
      '\t$(if $(filter 1,$(LOCATION)),@$(LOCATION_SCRIPT) start)',
    ].join('\n'),
  );
});
