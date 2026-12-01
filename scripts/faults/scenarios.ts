import type { Toxic } from './toxiproxy.ts';

/** The DynamoDB proxy of the compose `faults` profile, and the endpoint that routes the API through it. */
export const PROXY = { name: 'dynamodb', listen: '0.0.0.0:4568', upstream: 'floci:4566' } as const;
export const PROXY_ENDPOINT = 'http://127.0.0.1:4568';

/** Each scenario adds one toxic under a fixed name (so a repeat run sees it already active), then runs its probe. */
export interface Scenario {
  toxic: Toxic;
  probe: 'trip-flow' | 'correlated-500s';
}

export const SCENARIOS: Record<string, Scenario> = {
  'slow-dynamodb': { toxic: { name: 'slow-dynamodb', type: 'latency', attributes: { latency: 500, jitter: 200 } }, probe: 'trip-flow' },
  'dynamodb-down': { toxic: { name: 'dynamodb-down', type: 'reset_peer', attributes: { timeout: 0 } }, probe: 'correlated-500s' },
};
