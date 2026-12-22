import type { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb'
import {
  type DynamoDBDocumentClient,
  type PutCommand,
  type PutCommandOutput,
  QueryCommand,
  type QueryCommandInput,
  type QueryCommandOutput,
  type UpdateCommand,
  type UpdateCommandOutput,
} from '@aws-sdk/lib-dynamodb'
import { unmarshall } from '@aws-sdk/util-dynamodb'
import { isConditionalCheckFailure } from './dynamoErrors'
import type { VaultTableNames } from './config'

/**
 * What the driver's operations need. The driver builds it per call, so a spy on the client's `send`
 * (or a client set by `connect` after construction) is always the one used.
 */
export interface DynamoContext {
  client: DynamoDBDocumentClient
  tables: VaultTableNames
  /** Most log rows one query returns */
  syncLogPageSize: number
}

/** Sends a conditional write. Resolves to undefined, instead of throwing, when the condition fails. */
export async function sendConditional(client: DynamoDBDocumentClient, command: PutCommand): Promise<PutCommandOutput | undefined>
export async function sendConditional(client: DynamoDBDocumentClient, command: UpdateCommand): Promise<UpdateCommandOutput | undefined>
export async function sendConditional(client: DynamoDBDocumentClient, command: PutCommand | UpdateCommand) {
  try {
    // `send` takes one command type at a time; the overloads above give each caller its output type
    return await client.send(command as UpdateCommand)
  } catch (error) {
    if (!isConditionalCheckFailure(error)) {
      throw error
    }
    return undefined
  }
}

/**
 * Sends an update that asks for the stored record when its condition fails
 * (`ReturnValuesOnConditionCheckFailure`). Resolves to that record then, instead of throwing, with
 * only the given attributes of it: the rest, such as a whole snapshot, is dropped undecoded.
 */
export async function sendUnlessRefused(
  client: DynamoDBDocumentClient,
  command: UpdateCommand,
  attributes: readonly string[],
): Promise<{ written: UpdateCommandOutput } | { refusedBy: Record<string, unknown> }> {
  try {
    return { written: await client.send(command) }
  } catch (error) {
    if (!isConditionalCheckFailure(error)) {
      throw error
    }
    // The document client doesn't unmarshall what an error carries
    const { Item: stored } = error as ConditionalCheckFailedException
    if (!stored) {
      throw new Error('A refused write came back without the stored record', { cause: error })
    }
    const wanted = Object.entries(stored).filter(([name]) => attributes.includes(name))
    return { refusedBy: unmarshall(Object.fromEntries(wanted)) }
  }
}

/** Runs a query to the end, yielding the records of each page as it arrives */
export async function* queryAll(
  client: DynamoDBDocumentClient,
  input: Omit<QueryCommandInput, 'ExclusiveStartKey'>,
): AsyncGenerator<NonNullable<QueryCommandOutput['Items']>[number]> {
  let exclusiveStartKey: QueryCommandOutput['LastEvaluatedKey']
  do {
    const response = await client.send(new QueryCommand({ ...input, ExclusiveStartKey: exclusiveStartKey }))
    yield* response.Items ?? []
    exclusiveStartKey = response.LastEvaluatedKey
  } while (exclusiveStartKey)
}
