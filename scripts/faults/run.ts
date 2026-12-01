import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { signToken } from '../../src/http/auth.ts';
import { INTERNAL_MESSAGE } from '../../src/http/respond.ts';
import { startLocalServer } from '../../src/local/server.ts';
import { PROXY, PROXY_ENDPOINT, SCENARIOS, type Scenario } from './scenarios.ts';
import { createToxiproxy, type Toxiproxy } from './toxiproxy.ts';

// `make faults SCENARIO=<name>` (docs/fault-testing.md). Every side effect is injected for the unit tests.
const TOXIPROXY_URL = 'http://127.0.0.1:8474';
export const RESET_HINT = `reset Toxiproxy with 'curl -X POST ${TOXIPROXY_URL}/reset'`;
const EXPECTED_BODY = JSON.stringify({ error: { code: 'INTERNAL', message: INTERNAL_MESSAGE } });

export type Adapter = Pick<Server, 'address' | 'close' | 'closeAllConnections'>;

export interface RunnerDeps {
  toxiproxy: Toxiproxy;
  fetch: typeof globalThis.fetch;
  fileExists: (path: string) => boolean;
  /** Runs a command and returns its exit status (`null` if it was killed). */
  runCommand: (command: string, args: string[], env: NodeJS.ProcessEnv) => number | null;
  startAdapter: (port: number) => Promise<Adapter>;
  signToken: typeof signToken;
  env: NodeJS.ProcessEnv;
  log: (message: string) => void;
  error: (message: string) => void;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Fails after `ms` and aborts the request, so a stalled body read fails too, not only a slow connect. */
function within<T>(ms: number, label: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => (controller.abort(), reject(new Error(`${label} did not complete within ${ms} ms`))), ms);
  });
  return Promise.race([work(controller.signal), deadline]).finally(() => clearTimeout(timer));
}

const tripFlow = async (deps: RunnerDeps) =>
  deps.runCommand('make', ['e2e-local', 'E2E_ARGS=tests/e2e/trip-flow.test.ts'], { ...deps.env, AWS_ENDPOINT_URL_DYNAMODB: PROXY_ENDPOINT }) === 0;

/** True only for a correlated 500: the handler's INTERNAL body and a non-empty `x-correlation-id`. */
function correlated500(deps: RunnerDeps, method: string, url: string, headers: Record<string, string>, body?: string): Promise<boolean> {
  return within(10_000, `${method} ${url}`, async (signal) => {
    const res = await deps.fetch(url, { method, headers, body, redirect: 'error', signal });
    const text = await res.text();
    return res.status === 500 && text === EXPECTED_BODY && Boolean(res.headers.get('x-correlation-id'));
  });
}

async function correlated500s(deps: RunnerDeps): Promise<boolean> {
  const secret = deps.env.RIDECORE_JWT_SECRET;
  if (!secret) throw new Error('RIDECORE_JWT_SECRET is not set');
  deps.env.AWS_ENDPOINT_URL_DYNAMODB = PROXY_ENDPOINT; // before the adapter builds its DynamoDB client
  const server = await deps.startAdapter(0);
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('local adapter did not report a port');
    const base = `http://127.0.0.1:${address.port}`;
    const auth = { authorization: `Bearer ${await deps.signToken({ id: 'passenger-1', role: 'passenger' }, secret)}` };
    const list = await correlated500(deps, 'GET', `${base}/me/trips`, auth);
    const trip = JSON.stringify({ origin: { lat: 2.44, lng: -76.61 }, destination: { lat: 2.45, lng: -76.6 } });
    const headers = { ...auth, 'content-type': 'application/json', 'idempotency-key': randomUUID() };
    const create = await correlated500(deps, 'POST', `${base}/trips`, headers, trip);
    deps.log(`GET /me/trips correlated 500: ${list}; POST /trips correlated 500: ${create}`);
    return list && create;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const probes: Record<Scenario['probe'], (deps: RunnerDeps) => Promise<boolean>> = { 'trip-flow': tripFlow, 'correlated-500s': correlated500s };

/** Returns the exit code: 0 only when the probe passed and the toxic was removed. */
export async function runScenario(name: string | undefined, deps: RunnerDeps, scenarios = SCENARIOS): Promise<number> {
  const scenario = name && Object.hasOwn(scenarios, name) ? scenarios[name] : undefined;
  if (!scenario) {
    deps.error(`${name ? `Unknown scenario "${name}"` : 'No scenario given'}. Usage: make faults SCENARIO=<${Object.keys(scenarios).join('|')}>`);
    return 1;
  }
  if (!deps.fileExists('.env.deploy')) {
    deps.error(".env.deploy is missing; run 'make up' first");
    return 1;
  }
  const healthy = await within(2000, 'GET /version', (signal) => deps.fetch(`${TOXIPROXY_URL}/version`, { signal, redirect: 'error' }))
    .then((res) => res.ok)
    .catch(() => false);
  if (!healthy) {
    deps.error("Toxiproxy did not answer GET /version within 2 s; run 'docker compose --profile faults up -d toxiproxy'");
    return 1;
  }

  const toxic = scenario.toxic.name;
  try {
    await deps.toxiproxy.ensureProxy(PROXY.name, PROXY.listen, PROXY.upstream);
    await deps.toxiproxy.addToxic(PROXY.name, scenario.toxic);
  } catch (err) {
    // Not ours (already active, or never added): leave it in place.
    deps.error(`Could not add toxic "${toxic}": ${messageOf(err)}. Nothing was removed; if it is stale, ${RESET_HINT}`);
    return 1;
  }
  let outcome: string | undefined;
  try {
    if (!(await probes[scenario.probe](deps))) outcome = `Scenario "${name}" failed its probe`;
  } catch (err) {
    outcome = `Scenario "${name}" probe threw: ${messageOf(err)}`;
  }
  try {
    await deps.toxiproxy.removeToxic(PROXY.name, toxic);
  } catch (err) {
    deps.error(`${outcome ?? `Scenario "${name}" passed`}, but removing toxic "${toxic}" failed: ${messageOf(err)}. It may still be active; ${RESET_HINT}`);
    return 1;
  }
  if (outcome) {
    deps.error(outcome);
    return 1;
  }
  deps.log(`Scenario "${name}" passed`);
  return 0;
}

if (import.meta.main) {
  const deps: RunnerDeps = {
    toxiproxy: createToxiproxy({ baseUrl: TOXIPROXY_URL }),
    fetch: globalThis.fetch,
    fileExists: existsSync,
    runCommand: (command, args, env) => spawnSync(command, args, { stdio: 'inherit', env }).status,
    startAdapter: (port) => startLocalServer(port),
    signToken,
    env: process.env,
    log: console.log,
    error: console.error,
  };
  process.exit(await runScenario(process.argv[2], deps));
}
