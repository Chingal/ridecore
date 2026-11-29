import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Low-level client. Points at `AWS_ENDPOINT_URL_DYNAMODB` when it is set and not blank (so DynamoDB
 * can be routed through a fault proxy on its own port), otherwise at `AWS_ENDPOINT_URL` (Floci) as
 * today, and passes no endpoint when neither is usable (then the SDK resolves the default AWS endpoint).
 */
export function createDynamoClient(env: NodeJS.ProcessEnv = process.env): DynamoDBClient {
  const perService = env.AWS_ENDPOINT_URL_DYNAMODB?.trim();
  const endpoint = perService ? perService : env.AWS_ENDPOINT_URL;
  return new DynamoDBClient(endpoint ? { endpoint } : {});
}

export function createDocumentClient(client: DynamoDBClient = createDynamoClient()): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });
}
