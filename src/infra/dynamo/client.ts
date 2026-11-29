import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Low-level client. Points at `AWS_ENDPOINT_URL_DYNAMODB` when it is set and not blank (so DynamoDB
 * can be routed through a fault proxy on its own port), otherwise at `AWS_ENDPOINT_URL` (Floci) as
 * today, and passes no endpoint when neither is usable (then the SDK resolves the default AWS endpoint).
 * The SDK reads both variables itself when no endpoint is passed and fails on a blank one ("Invalid
 * URL"), so a whitespace-only value also turns off that read.
 */
export function createDynamoClient(env: NodeJS.ProcessEnv = process.env): DynamoDBClient {
  const vars = [env.AWS_ENDPOINT_URL_DYNAMODB, env.AWS_ENDPOINT_URL];
  const endpoint = vars.map((v) => v?.trim()).find(Boolean);
  if (endpoint) return new DynamoDBClient({ endpoint });
  return new DynamoDBClient(vars.some((v) => v && !v.trim()) ? { ignoreConfiguredEndpointUrls: true } : {});
}

export function createDocumentClient(client: DynamoDBClient = createDynamoClient()): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });
}
