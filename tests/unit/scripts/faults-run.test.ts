import { afterEach, expect, it, vi } from 'vitest';
import { type Adapter, RESET_HINT, runScenario } from '../../../scripts/faults/run.ts';
import { PROXY_ENDPOINT } from '../../../scripts/faults/scenarios.ts';
import type { Toxic, Toxiproxy } from '../../../scripts/faults/toxiproxy.ts';
import { signToken, verifyToken } from '../../../src/http/auth.ts';

const SECRET = 'faults-runner-test-secret-0123456789';
const BODY = '{"error":{"code":"INTERNAL","message":"Internal server error"}}';
const CORRELATED = { 'x-correlation-id': 'cid-1' };
const answer = (status = 500, body = BODY, headers: Record<string, string> = CORRELATED) => new Response(body, { status, headers });
const stalled = () => new Response(new ReadableStream({ start() {} }), { status: 500, headers: CORRELATED });
const HAPPY = ['GET /version', 'ensureProxy dynamodb 0.0.0.0:4568 floci:4566'];

interface Over {
  envDeploy?: boolean;
  health?: () => Promise<Response>;
  command?: () => number | null;
  probe?: (index: number) => Response;
  toxi?: Partial<Toxiproxy>;
  sign?: typeof signToken;
}

function harness(over: Over = {}) {
  const calls: string[] = [];
  const errors: string[] = [];
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const commands: unknown[][] = [];
  const servers: Array<{ port: number; closed: boolean; endpoint?: string }> = [];
  const env: NodeJS.ProcessEnv = { RIDECORE_JWT_SECRET: SECRET, HOME: '/home/dev' };
  // No removeToxics or reset: the runner must never clear toxics it did not add.
  const toxiproxy = {
    ensureProxy: async (...a: string[]) => void calls.push(`ensureProxy ${a.join(' ')}`),
    addToxic: async (p: string, t: Toxic) => (calls.push(`addToxic ${p} ${t.name}`), over.toxi?.addToxic?.(p, t)),
    removeToxic: async (p: string, n: string) => (calls.push(`removeToxic ${p} ${n}`), over.toxi?.removeToxic?.(p, n)),
  } as Toxiproxy;
  const fetch = (async (url: string, init: RequestInit) => {
    if (url === 'http://127.0.0.1:8474/version') return calls.push(`${init.method ?? 'GET'} /version`), over.health ? over.health() : answer(200, '2.12.0');
    requests.push({ url, init });
    return (over.probe ?? (() => answer()))(requests.length - 1);
  }) as typeof globalThis.fetch;
  const startAdapter = async (port: number) => {
    const s = { port, closed: false, endpoint: env.AWS_ENDPOINT_URL_DYNAMODB };
    servers.push(s);
    calls.push('probe');
    const close = (cb?: () => void) => ((s.closed = true), cb?.());
    return { address: () => ({ address: '127.0.0.1', family: 'IPv4', port: 5555 }), close, closeAllConnections: () => {} } as unknown as Adapter;
  };
  const runCommand = (...a: unknown[]) => (commands.push(a), calls.push('probe'), over.command ? over.command() : 0);
  const deps = { toxiproxy, fetch, runCommand, startAdapter, env, fileExists: (p: string) => p === '.env.deploy' && (over.envDeploy ?? true), signToken: over.sign ?? signToken, log: () => {}, error: (m: string) => void errors.push(m) };
  return { deps, calls, errors, requests, commands, servers };
}

afterEach(() => void vi.useRealTimers());

it('runner refuses to start without its preconditions', async () => {
  const health = 'docker compose --profile faults up -d toxiproxy';
  const cases: Array<[string | undefined, Over, string, string[]]> = [
    [undefined, {}, 'No scenario given. Usage: make faults SCENARIO=<slow-dynamodb|dynamodb-down>', []],
    ['nope', {}, 'Unknown scenario "nope". Usage: make faults SCENARIO=<slow-dynamodb|dynamodb-down>', []],
    ['constructor', {}, 'Unknown scenario "constructor"', []],
    ['slow-dynamodb', { envDeploy: false }, "run 'make up'", []],
    ['slow-dynamodb', { health: async () => answer(503, '') }, health, ['GET /version']],
    ['slow-dynamodb', { health: () => Promise.reject(new TypeError('fetch failed')) }, health, ['GET /version']],
  ];
  for (const [name, over, message, calls] of cases) {
    const h = harness(over);
    expect(await runScenario(name, h.deps)).toBe(1);
    expect(h.calls).toEqual(calls);
    expect(h.errors.join('\n')).toContain(message);
  }

  vi.useFakeTimers();
  const h = harness({ health: () => new Promise(() => {}) });
  const run = runScenario('slow-dynamodb', h.deps);
  await vi.advanceTimersByTimeAsync(1999);
  expect(h.errors).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await run).toBe(1);
  expect(h.calls).toEqual(['GET /version']);
  expect(h.errors.join('\n')).toContain(health);
});

it('runner removes only its own toxic', async () => {
  const own = [...HAPPY, 'addToxic dynamodb slow-dynamodb', 'probe', 'removeToxic dynamodb slow-dynamodb'];
  const outcomes: Array<[Over, number, string | undefined]> = [
    [{ command: () => 0 }, 0, undefined],
    [{ command: () => 1 }, 1, 'Scenario "slow-dynamodb" failed its probe'],
    [{ command: () => { throw new Error('spawn make ENOENT'); } }, 1, 'Scenario "slow-dynamodb" probe threw: spawn make ENOENT'],
  ];
  for (const [over, code, message] of outcomes) {
    const h = harness(over);
    expect(await runScenario('slow-dynamodb', h.deps)).toBe(code);
    expect(h.calls).toEqual(own);
    expect(h.errors).toEqual(message ? [message] : []);
  }

  const active = harness({ toxi: { addToxic: () => Promise.reject(new Error('toxic "slow-dynamodb" is already active on proxy "dynamodb"')) } });
  expect(await runScenario('slow-dynamodb', active.deps)).toBe(1);
  expect(active.calls).toEqual([...HAPPY, 'addToxic dynamodb slow-dynamodb']);
  expect(active.commands).toEqual([]);
  expect(active.errors.join('\n')).toContain('already active');

  for (const command of [() => 0, () => 1]) {
    const h = harness({ command, toxi: { removeToxic: () => Promise.reject(new Error('DELETE -> 500')) } });
    expect(await runScenario('slow-dynamodb', h.deps)).toBe(1);
    expect(h.calls).toEqual(own);
    expect(h.errors.join('\n')).toMatch(/removing toxic "slow-dynamodb" failed: DELETE -> 500\. It may still be active/);
    expect(h.errors.join('\n')).toContain(RESET_HINT);
  }
});

it('slow-dynamodb runs the trip flow through the proxy', async () => {
  for (const [status, code] of [[0, 0], [1, 1], [2, 1], [null, 1]] as const) {
    const h = harness({ command: () => status });
    expect(await runScenario('slow-dynamodb', h.deps)).toBe(code);
    expect(h.commands).toEqual([
      ['make', ['e2e-local', 'E2E_ARGS=tests/e2e/trip-flow.test.ts'], { RIDECORE_JWT_SECRET: SECRET, HOME: '/home/dev', AWS_ENDPOINT_URL_DYNAMODB: PROXY_ENDPOINT }],
    ]);
  }
});

it('dynamodb-down expects correlated 500s', async () => {
  const ok = harness();
  expect(await runScenario('dynamodb-down', ok.deps)).toBe(0);
  expect(ok.servers).toEqual([{ port: 0, closed: true, endpoint: PROXY_ENDPOINT }]);
  const [list, create] = ok.requests;
  expect([list?.url, list?.init.method, create?.url, create?.init.method]).toEqual(['http://127.0.0.1:5555/me/trips', 'GET', 'http://127.0.0.1:5555/trips', 'POST']);
  expect(await verifyToken((list?.init.headers as Record<string, string>).authorization, SECRET)).toEqual({ id: 'passenger-1', role: 'passenger' });
  const headers = create?.init.headers as Record<string, string>;
  expect(await verifyToken(headers.authorization, SECRET)).toEqual({ id: 'passenger-1', role: 'passenger' });
  expect(headers['content-type']).toBe('application/json');
  expect(JSON.parse(String(create?.init.body))).toEqual({ origin: { lat: 2.44, lng: -76.61 }, destination: { lat: 2.45, lng: -76.6 } });
  const again = harness();
  await runScenario('dynamodb-down', again.deps);
  expect(headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  expect((again.requests[1]?.init.headers as Record<string, string>)['idempotency-key']).not.toBe(headers['idempotency-key']);

  const wrong = [
    () => answer(201),
    () => answer(500, BODY.replace('INTERNAL', 'NOT_FOUND')),
    () => answer(500, BODY.replace('Internal server error', 'boom')),
    () => answer(500, BODY, {}),
    () => answer(500, BODY, { 'x-correlation-id': '' }),
  ];
  for (const bad of [0, 1]) {
    for (const make of wrong) {
      const h = harness({ probe: (i) => (i === bad ? make() : answer()) });
      expect(await runScenario('dynamodb-down', h.deps)).toBe(1);
      expect(h.servers.map((s) => s.closed)).toEqual([true]);
      expect(h.calls.at(-1)).toBe('removeToxic dynamodb dynamodb-down');
    }
  }

  vi.useFakeTimers();
  for (const [stall, route] of [[0, 'GET http://127.0.0.1:5555/me/trips'], [1, 'POST http://127.0.0.1:5555/trips']] as const) {
    const slow = harness({ probe: (i) => (i === stall ? stalled() : answer()), sign: async () => 'token' });
    const run = runScenario('dynamodb-down', slow.deps);
    await vi.advanceTimersByTimeAsync(9999);
    expect(slow.servers.map((s) => s.closed)).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run).toBe(1);
    expect(slow.errors.join('\n')).toContain(`${route} did not complete within 10000 ms`);
    expect(slow.servers.map((s) => s.closed)).toEqual([true]);
  }
});
