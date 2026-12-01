# Fault testing (local)

Unit tests stub DynamoDB as either working or down. These scenarios put real latency and dropped connections between the API and DynamoDB, through the [Toxiproxy](https://github.com/Shopify/toxiproxy/blob/v2.12.0/README.md#toxics) proxy `dynamodb` (listen `0.0.0.0:4568`, upstream `floci:4566`), to see whether a slow store turns into wrong answers, hung requests or uncorrelated 5xx.

## Setup

```bash
make up                                          # the stack in Floci; writes .env.deploy
docker compose --profile faults up -d toxiproxy  # API on 127.0.0.1:8474, DynamoDB proxy on 127.0.0.1:4568
make faults SCENARIO=slow-dynamodb               # or SCENARIO=dynamodb-down
```

The runner (`scripts/faults/run.ts`) stops before touching Toxiproxy when `.env.deploy` is missing, and before any proxy or toxic change when `GET /version` does not answer within 2 s. It adds one toxic under a fixed name, runs the probe and removes that toxic whether the probe passed, failed or threw. If the toxic is already active it stops without deleting it. An existing `dynamodb` proxy is reused when its upstream matches, without checking its listener or enabled flag, so a hand-edited proxy can make `dynamodb-down` pass without any toxic in the path; reset Toxiproxy first if in doubt.

## Scenarios

| Scenario | Toxic | Probe | A pass establishes |
|---|---|---|---|
| `slow-dynamodb` | `latency` 500 ms, jitter 200 ms | `make e2e-local E2E_ARGS=tests/e2e/trip-flow.test.ts` with `AWS_ENDPOINT_URL_DYNAMODB=http://127.0.0.1:4568`; passes on exit 0 | a slow store delays the trip flow but does not break it or change its answers |
| `dynamodb-down` | `reset_peer` | the local adapter (`startLocalServer(0)`) with the same override; `GET /me/trips` and `POST /trips` with a passenger token must each be a 500 with body `{"error":{"code":"INTERNAL","message":"Internal server error"}}` and a non-empty `x-correlation-id`, within 10 s | a failing store becomes a fast, correlated 500, not a hang or a leaked error |

With the override, both the local adapter and the trip test's own DynamoDB calls go through the proxy.

## Out of reach

- **Failing SQS**, and the event consumers inside Floci: their DynamoDB and SQS paths are not faulted, so only the API's side of the store is tested.
- **Faults under k6 load**: k6 drives the Lambdas inside Floci (`docs/load-testing.md`), which do not pass through a host-side proxy.
- **Cleanup after the runner is killed**: the toxic stays active. Recover with `curl -X POST http://127.0.0.1:8474/reset`.

These stay open in #21. Measured results go here in a later change.
