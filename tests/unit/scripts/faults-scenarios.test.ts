import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { RESET_HINT } from '../../../scripts/faults/run.ts';
import { PROXY, PROXY_ENDPOINT, SCENARIOS } from '../../../scripts/faults/scenarios.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));

it('scenarios define their toxics', () => {
  expect(PROXY).toEqual({ name: 'dynamodb', listen: '0.0.0.0:4568', upstream: 'floci:4566' });
  expect(PROXY_ENDPOINT).toBe('http://127.0.0.1:4568');
  expect(SCENARIOS).toEqual({
    'slow-dynamodb': { toxic: { name: 'slow-dynamodb', type: 'latency', attributes: { latency: 500, jitter: 200 } }, probe: 'trip-flow' },
    'dynamodb-down': { toxic: { name: 'dynamodb-down', type: 'reset_peer', attributes: { timeout: 0 } }, probe: 'correlated-500s' },
  });
});

it('make faults and the docs match the scenarios', () => {
  const dry = spawnSync('make', ['-n', 'faults', 'SCENARIO=slow-dynamodb'], { cwd: root, encoding: 'utf8', env: { ...process.env, MAKEFLAGS: '' } });
  expect(dry.status).toBe(0);
  expect(dry.stdout.trim()).toBe('node --import ./scripts/load-env.ts scripts/faults/run.ts slow-dynamodb');

  const docs = readFileSync(`${root}docs/fault-testing.md`, 'utf8');
  for (const name of Object.keys(SCENARIOS)) expect(docs).toContain(`\`${name}\``);
  for (const text of ['make up', 'docker compose --profile faults up -d toxiproxy', 'Failing SQS', 'k6', 'killed', RESET_HINT.match(/'(.*)'/)![1]!]) {
    expect(docs).toContain(text);
  }
});
