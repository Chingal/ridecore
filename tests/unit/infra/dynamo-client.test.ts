import { expect, it } from 'vitest';
import { createDynamoClient } from '../../../src/infra/dynamo/client.ts';

// Resolve the endpoint the client would actually call. The AWS SDK keeps a custom endpoint as an
// async provider on `config.endpoint`; with no endpoint it leaves `config.endpoint` undefined.
async function resolve(env: NodeJS.ProcessEnv): Promise<{ hostname: string; port?: number } | undefined> {
  const endpoint = createDynamoClient(env).config.endpoint;
  return typeof endpoint === 'function' ? await endpoint() : undefined;
}

const GLOBAL = 'http://127.0.0.1:4567';
const PER_SERVICE = 'http://127.0.0.1:4568';

it('DynamoDB endpoint: per-service variable, fallback and none', async () => {
  // Per-service set wins over the global (different ports, so a wrong pick is caught).
  expect(await resolve({ AWS_ENDPOINT_URL_DYNAMODB: PER_SERVICE, AWS_ENDPOINT_URL: GLOBAL })).toMatchObject({
    hostname: '127.0.0.1',
    port: 4568,
  });

  // Per-service set, no global: still the per-service endpoint.
  expect(await resolve({ AWS_ENDPOINT_URL_DYNAMODB: PER_SERVICE })).toMatchObject({ hostname: '127.0.0.1', port: 4568 });

  // Per-service set, global empty: still the per-service endpoint.
  expect(await resolve({ AWS_ENDPOINT_URL_DYNAMODB: PER_SERVICE, AWS_ENDPOINT_URL: '' })).toMatchObject({
    hostname: '127.0.0.1',
    port: 4568,
  });

  // Per-service whitespace-only counts as unset: fall back to the global.
  expect(await resolve({ AWS_ENDPOINT_URL_DYNAMODB: '   ', AWS_ENDPOINT_URL: GLOBAL })).toMatchObject({
    hostname: '127.0.0.1',
    port: 4567,
  });

  // Per-service empty counts as unset: fall back to the global (kills a `??` that only treats undefined as unset).
  expect(await resolve({ AWS_ENDPOINT_URL_DYNAMODB: '', AWS_ENDPOINT_URL: GLOBAL })).toMatchObject({
    hostname: '127.0.0.1',
    port: 4567,
  });

  // Global only: the global endpoint, as today.
  expect(await resolve({ AWS_ENDPOINT_URL: GLOBAL })).toMatchObject({ hostname: '127.0.0.1', port: 4567 });

  // Global empty keeps today's behaviour: no endpoint.
  expect(await resolve({ AWS_ENDPOINT_URL: '' })).toBeUndefined();

  // Per-service blank and global empty: nothing usable, no endpoint.
  expect(await resolve({ AWS_ENDPOINT_URL_DYNAMODB: '   ', AWS_ENDPOINT_URL: '' })).toBeUndefined();

  // Neither variable: no endpoint.
  expect(await resolve({})).toBeUndefined();
});
