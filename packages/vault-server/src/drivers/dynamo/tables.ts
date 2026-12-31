import type { CreateTableCommandInput, GlobalSecondaryIndex } from '@aws-sdk/client-dynamodb'
import type { VaultTableNames } from './config'

export type VaultTableDefinition = Pick<
  CreateTableCommandInput,
  'TableName' | 'KeySchema' | 'AttributeDefinitions' | 'GlobalSecondaryIndexes'
>

/**
 * A global secondary index an app adds to the accounts table, keyed by one string attribute. Records
 * without that attribute are left out, so an app can keep a small index of the accounts it needs to
 * visit rather than scanning them all. Deployments declare the same index in their infrastructure.
 */
export interface AccountIndex {
  name: string
  /** The string attribute the index is keyed by */
  partitionKey: string
  /** The attributes besides the keys that the index holds */
  attributes: string[]
}

function toGlobalSecondaryIndex({ name, partitionKey, attributes }: AccountIndex): GlobalSecondaryIndex {
  return {
    IndexName: name,
    KeySchema: [{ AttributeName: partitionKey, KeyType: 'HASH' }],
    Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: attributes },
  }
}

/**
 * The items table's index for the manifest, keyed like the table but holding only what the manifest
 * reads. A query is billed by the size of the records it reads, so querying the table itself would
 * read every snapshot in the account. Deployments declare the same index in their infrastructure.
 */
export const MANIFEST_INDEX = {
  name: 'ManifestIndex',
  attributes: ['version', 'modifiedAt', 'metadata', 'deleted', 'heads'],
}

/** The key schemas of the vault's tables, and the app's account indexes, for creating them */
export function getVaultTableDefinitions(
  tables: VaultTableNames,
  accountIndexes: readonly AccountIndex[] = [],
): VaultTableDefinition[] {
  // DynamoDB rejects an attribute defined twice, and indexes can share a partition key
  const accountIndexKeys = [...new Set(accountIndexes.map(index => index.partitionKey))]
  return [
    {
      TableName: tables.items,
      KeySchema: [
        { AttributeName: 'account', KeyType: 'HASH' },
        { AttributeName: 'item', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'account', AttributeType: 'S' },
        { AttributeName: 'item', AttributeType: 'S' },
      ],
      GlobalSecondaryIndexes: [{
        IndexName: MANIFEST_INDEX.name,
        KeySchema: [
          { AttributeName: 'account', KeyType: 'HASH' },
          { AttributeName: 'item', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: [...MANIFEST_INDEX.attributes] },
      }],
    },
    {
      TableName: tables.accounts,
      KeySchema: [
        { AttributeName: 'account', KeyType: 'HASH' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'account', AttributeType: 'S' },
        ...accountIndexKeys.map(key => ({ AttributeName: key, AttributeType: 'S' as const })),
      ],
      ...(accountIndexes.length > 0 ? { GlobalSecondaryIndexes: accountIndexes.map(toGlobalSecondaryIndex) } : {}),
    },
    {
      TableName: tables.syncLog,
      KeySchema: [
        { AttributeName: 'account', KeyType: 'HASH' },
        { AttributeName: 'seq', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'account', AttributeType: 'S' },
        { AttributeName: 'seq', AttributeType: 'N' },
      ],
    },
    {
      // Rows expire through a TTL on `expiresAt`, which deployments enable on the table
      TableName: tables.loginThrottle,
      KeySchema: [
        { AttributeName: 'key', KeyType: 'HASH' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'key', AttributeType: 'S' },
      ],
    },
  ]
}
