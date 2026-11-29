import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { afterEach, expect, it, vi } from 'vitest';
import { createDynamoClient } from '../../../src/infra/dynamo/client.ts';

afterEach(() => vi.unstubAllEnvs());

// Send a real command and capture where it would go, stopping before the network. The SDK reads the
// endpoint variables from process.env itself when no endpoint is passed, so they are stubbed there.
async function target(vars: { AWS_ENDPOINT_URL_DYNAMODB?: string; AWS_ENDPOINT_URL?: string }, configFile = '/nonexistent'): Promise<string> {
  vi.stubEnv('AWS_CONFIG_FILE', configFile); // keeps a developer's ~/.aws/config and profile out of the test
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('AWS_IGNORE_CONFIGURED_ENDPOINT_URLS', undefined);
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', vars.AWS_ENDPOINT_URL_DYNAMODB);
  vi.stubEnv('AWS_ENDPOINT_URL', vars.AWS_ENDPOINT_URL);
  const client = createDynamoClient();
  let seen = '';
  client.middlewareStack.add(
    () => async (args) => {
      const req = args.request as { hostname: string; port?: number };
      seen = `${req.hostname}:${req.port ?? 443}`;
      throw new Error('captured');
    },
    { step: 'build' },
  );
  await expect(client.send(new ListTablesCommand({}))).rejects.toThrow('captured');
  return seen;
}

const AWS = 'dynamodb.us-east-1.amazonaws.com:443';

it('DynamoDB endpoint: per-service variable, fallback and none', async () => {
  // Per-service set wins over the global (different ports, so a wrong pick is caught).
  expect(await target({ AWS_ENDPOINT_URL_DYNAMODB: 'http://127.0.0.1:4568', AWS_ENDPOINT_URL: 'http://127.0.0.1:4567' })).toBe('127.0.0.1:4568');
  expect(await target({ AWS_ENDPOINT_URL_DYNAMODB: 'http://127.0.0.1:4568', AWS_ENDPOINT_URL: '' })).toBe('127.0.0.1:4568');

  // Per-service empty or whitespace-only counts as unset: fall back to the global.
  expect(await target({ AWS_ENDPOINT_URL_DYNAMODB: '   ', AWS_ENDPOINT_URL: 'http://127.0.0.1:4567' })).toBe('127.0.0.1:4567');
  expect(await target({ AWS_ENDPOINT_URL_DYNAMODB: '', AWS_ENDPOINT_URL: 'http://127.0.0.1:4567' })).toBe('127.0.0.1:4567');

  // Global only: the global endpoint, as today.
  expect(await target({ AWS_ENDPOINT_URL: 'http://127.0.0.1:4567' })).toBe('127.0.0.1:4567');

  // Nothing usable: the default AWS endpoint, never "Invalid URL" from a blank value the SDK reads itself.
  expect(await target({ AWS_ENDPOINT_URL: '' })).toBe(AWS);
  expect(await target({ AWS_ENDPOINT_URL: '  ' })).toBe(AWS);
  expect(await target({ AWS_ENDPOINT_URL_DYNAMODB: '   ', AWS_ENDPOINT_URL: '' })).toBe(AWS);
  expect(await target({})).toBe(AWS);

  // An empty global still lets the SDK read the shared config file's endpoint_url, as today.
  const config = join(mkdtempSync(join(tmpdir(), 'ridecore-')), 'config');
  writeFileSync(config, '[default]\nendpoint_url = http://127.0.0.1:4599\n');
  expect(await target({ AWS_ENDPOINT_URL: '' }, config)).toBe('127.0.0.1:4599');
});
