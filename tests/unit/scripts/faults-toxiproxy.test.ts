import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createToxiproxy } from '../../../scripts/faults/toxiproxy.ts';

type Call = [method: string, url: string, body?: unknown];

function fakeResponse(status: number, json?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
  } as unknown as Response;
}

function fakeFetch(handler: (method: string, path: string, body: unknown) => Response) {
  const calls: Call[] = [];
  const redirects: unknown[] = [];
  const fn = (async (url: string | URL, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const path = new URL(String(url)).pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    // Answer on a later macrotask, recording the call only then: a method that does not await its
    // request returns before its call is recorded, so the call lists below come out short.
    await new Promise((r) => setTimeout(r, 0));
    calls.push(body === undefined ? [method, String(url)] : [method, String(url), body]);
    redirects.push(init.redirect);
    return handler(method, path, body);
  }) as unknown as typeof globalThis.fetch;
  return { fn, calls, redirects };
}

it('toxiproxy client sends the expected requests', async () => {
  const { fn, calls, redirects } = fakeFetch((method, path) => {
    if (method === 'GET' && path === '/proxies/dynamodb') return fakeResponse(404);
    if (method === 'POST' && path === '/proxies') return fakeResponse(201, {});
    if (method === 'POST' && path === '/proxies/dynamodb/toxics') return fakeResponse(200, {});
    if (method === 'GET' && path === '/proxies/dynamodb/toxics') return fakeResponse(200, [{ name: 'latency' }, { name: 'down#2' }]);
    if (method === 'DELETE') return fakeResponse(204);
    if (method === 'POST' && path === '/reset') return fakeResponse(204);
    return fakeResponse(500);
  });
  const client = createToxiproxy({ fetch: fn });

  await expect(client.ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).resolves.toBeUndefined();
  await expect(client.addToxic('dynamodb', { name: 'latency', type: 'latency', attributes: { latency: 1000 } })).resolves.toBeUndefined();
  await expect(client.removeToxics('dynamodb')).resolves.toBeUndefined();
  await expect(client.removeToxic('dynamodb', 'slow#1')).resolves.toBeUndefined();
  await expect(client.reset()).resolves.toBeUndefined();

  // Redirects are never followed; they come back as answers (checked in the next test).
  expect(redirects).toEqual(calls.map(() => 'manual'));
  const base = 'http://127.0.0.1:8474';
  expect(calls).toEqual([
    ['GET', `${base}/proxies/dynamodb`],
    ['POST', `${base}/proxies`, { name: 'dynamodb', listen: '0.0.0.0:4568', upstream: 'floci:4566', enabled: true }],
    ['POST', `${base}/proxies/dynamodb/toxics`, { name: 'latency', type: 'latency', attributes: { latency: 1000 } }],
    ['GET', `${base}/proxies/dynamodb/toxics`],
    // Two toxics listed, two removed; names are URL-encoded in paths, so a '#' is not cut off as a fragment.
    ['DELETE', `${base}/proxies/dynamodb/toxics/latency`],
    ['DELETE', `${base}/proxies/dynamodb/toxics/down%232`],
    ['DELETE', `${base}/proxies/dynamodb/toxics/slow%231`], // one toxic by name, no listing first
    ['POST', `${base}/reset`],
  ]);

  const named = fakeFetch((method, path) => (method === 'GET' && path.endsWith('/toxics') ? fakeResponse(200, [{ name: 't' }]) : fakeResponse(404)));
  await expect(createToxiproxy({ fetch: named.fn }).ensureProxy('db#1', '0.0.0.0:1', 'up:1')).rejects.toThrow();
  await expect(createToxiproxy({ fetch: named.fn }).addToxic('db#1', { name: 'x', type: 'latency' })).rejects.toThrow();
  await expect(createToxiproxy({ fetch: named.fn }).removeToxics('db#1')).rejects.toThrow(/DELETE \/proxies\/db%231\/toxics\/t -> 404/);
  expect(named.calls.map((c) => c[1].slice(base.length))).toEqual(['/proxies/db%231', '/proxies', '/proxies/db%231/toxics', '/proxies/db%231/toxics', '/proxies/db%231/toxics/t']);

  // Custom base URL is used (a trailing slash does not double); only http(s) base URLs are accepted.
  const custom = fakeFetch(() => fakeResponse(204));
  await createToxiproxy({ baseUrl: 'https://proxy.test:9999/', fetch: custom.fn }).reset();
  expect(custom.calls[0]?.[1]).toBe('https://proxy.test:9999/reset');
  expect(() => createToxiproxy({ baseUrl: 'data:text/plain,x', fetch: custom.fn })).toThrow(/http\(s\)/);
  expect(() => createToxiproxy({ baseUrl: 'http://proxy.test/?tenant=dev', fetch: custom.fn })).toThrow(/http\(s\)/);

  // No options at all: default base URL and globalThis.fetch.
  const stub = fakeFetch(() => fakeResponse(204));
  vi.stubGlobal('fetch', stub.fn);
  try {
    await createToxiproxy().reset();
    expect(stub.calls[0]?.[1]).toBe('http://127.0.0.1:8474/reset');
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
  expect(idem.calls.every((c) => c[0] === 'GET')).toBe(true); // never created again

  // An existing proxy with a different upstream is a conflict.
  const conflict = fakeFetch(() => fakeResponse(200, { name: 'dynamodb', listen: '[::]:4568', upstream: 'other:9999' }));
  const conflictClient = createToxiproxy({ fetch: conflict.fn });
  await expect(conflictClient.ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).rejects.toThrow(/other:9999.*floci:4566|floci:4566.*other:9999/);
  expect(conflict.calls).toHaveLength(1); // only the GET, no create

  // A 409 on create means another caller won the race: accepted with the same upstream, a conflict otherwise,
  // and the 409 itself is reported if the proxy is gone again.
  const race = (upstream?: string) => {
    let gets = 0;
    return fakeFetch((method) => {
      if (method === 'POST') return fakeResponse(409);
      return gets++ === 0 || !upstream ? fakeResponse(404) : fakeResponse(200, { name: 'dynamodb', listen: '[::]:4568', upstream });
    });
  };
  await expect(createToxiproxy({ fetch: race('floci:4566').fn }).ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).resolves.toBeUndefined();
  await expect(createToxiproxy({ fetch: race('other:9999').fn }).ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).rejects.toThrow(/other:9999/);
  await expect(createToxiproxy({ fetch: race().fn }).ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).rejects.toThrow(/POST \/proxies -> 409/);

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
  await expect(createToxiproxy({ fetch: resetFails.fn }).removeToxic('dynamodb', 'slow-dynamodb')).rejects.toThrow(/DELETE \/proxies\/dynamodb\/toxics\/slow-dynamodb -> 500/);
  await expect(createToxiproxy({ fetch: resetFails.fn }).reset()).rejects.toThrow(/POST \/reset -> 500/);

  // A redirect is not followed: it is a failed answer reported with its status.
  const redirects = fakeFetch(() => fakeResponse(302));
  await expect(createToxiproxy({ fetch: redirects.fn }).reset()).rejects.toThrow(/POST \/reset -> 302/);
  await expect(createToxiproxy({ fetch: redirects.fn }).ensureProxy('dynamodb', '0.0.0.0:4568', 'floci:4566')).rejects.toThrow(/GET \/proxies\/dynamodb -> 302/);

  // A request that gets no answer (a rejected fetch) throws with the method, the path and the cause's message.
  const rejecting = (async () => {
    throw new Error('ECONNREFUSED');
  }) as unknown as typeof globalThis.fetch;
  await expect(createToxiproxy({ fetch: rejecting }).reset()).rejects.toThrow(/POST \/reset.*ECONNREFUSED/);
  const rejectingString = (async () => {
    throw 'socket hang up';
  }) as unknown as typeof globalThis.fetch;
  await expect(createToxiproxy({ fetch: rejectingString }).reset()).rejects.toThrow(/POST \/reset failed: socket hang up/);
});

it('compose declares toxiproxy behind the faults profile', () => {
  const compose = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
  const makefile = readFileSync(new URL('../../../Makefile', import.meta.url), 'utf8');

  const flociStart = compose.indexOf('  floci:');
  const toxiproxyStart = compose.indexOf('  toxiproxy:');
  expect(flociStart).toBeGreaterThanOrEqual(0);
  expect(toxiproxyStart).toBeGreaterThan(flociStart);
  // Both services sit under the top-level `services:` key, which is the first line of the file.
  expect(compose.slice(0, flociStart)).toBe('services:\n');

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
