import {
  BatchGetCommand,
  type BatchGetCommandInput,
  UpdateCommand,
  type UpdateCommandOutput,
} from '@aws-sdk/lib-dynamodb'
import { chunk, CryptoResultSchema, type ItemId, type ManifestEntry } from '@vault/shared'
import type {
  BaseData,
  FetchedVaultItem,
  ItemFormatSummary,
  SetItemOptions,
  SetItemResult,
  VaultItem,
} from '../vaultDriver'
import type { VaultTableNames } from './config'
import { buildUpdateParams, partitionKeyCondition, projection, RawUpdateValue } from './expressions'
import { sendBatchWithRetry } from './batchRetry'
import { fromStoredItem, storedItemSize, toStoredItem, validateItem } from './items'
import { queryAll, sendConditional, sendUnlessRefused, type DynamoContext } from './commands'
import { MANIFEST_INDEX } from './tables'

const FETCH_BATCH_SIZE = 100

const ITEM_DATA_PROJECTION = projection(['item', 'metadata', 'cipher', 'snapshot', 'version'])

/** The attributes `readManifestEntry` needs of a refused write's record */
const CONFLICT_ATTRIBUTES = ['version', 'metadata', 'deleted', 'heads']

export async function setItem(
  { client, tables }: DynamoContext,
  item: VaultItem,
  { baseVersion }: SetItemOptions = {},
): Promise<SetItemResult> {
  const itemToPersist = toStoredItem(item)

  // Measured as stored, with the snapshot in binary. Clients limit its base64 text, which is
  // longer, so the server never rejects a snapshot that a client's own size check let through.
  validateItem(itemToPersist)

  // Deletion is terminal. A snapshot from a device that hasn't seen the delete yet still replaces
  // the stored one (hydration merges, so that is harmless), but must keep the item deleted.
  if (itemToPersist.metadata.deleted !== true) {
    const update = itemUpdate(itemToPersist)
    const command = updateItemCommand(tables, itemToPersist, update, { unlessDeleted: true, baseVersion })
    if (baseVersion === undefined) {
      const written = await sendConditional(client, command)
      if (written) {
        return writeResult(itemToPersist, update, written)
      }
    } else {
      const outcome = await sendUnlessRefused(client, command, CONFLICT_ATTRIBUTES)
      if ('written' in outcome) {
        return writeResult(itemToPersist, update, outcome.written)
      }
      // A tombstone refuses every live snapshot, whatever its version, so that's no conflict
      const { isDeleted, ...conflict } = readManifestEntry(outcome.refusedBy, itemToPersist.item as ItemId)
      if (!isDeleted) {
        return { version: 0, storageDelta: 0, conflict }
      }
    }
  }
  // Nothing reads a deleted item's content (clients learn of the delete from the manifest), so a
  // tombstone keeps only the item's metadata, dropping any payload it was sent and the one stored.
  const tombstone: VaultItem = {
    account: itemToPersist.account,
    item: itemToPersist.item,
    metadata: { ...itemToPersist.metadata, deleted: true },
  }
  const update = tombstoneUpdate(tombstone)
  // A tombstone sent without a payload only marks an existing item deleted. Creating rows for IDs
  // the server has never seen would get round the storage quota, which only batches carrying a
  // snapshot are checked against, and grow the manifest without limit.
  const payloadless = !itemToPersist.snapshot && !itemToPersist.cipher
  if (!payloadless) {
    return writeResult(tombstone, update, await client.send(updateItemCommand(tables, tombstone, update)))
  }
  const written = await sendConditional(client, updateItemCommand(tables, tombstone, update, { mustExist: true }))
  return written ? writeResult(tombstone, update, written) : { version: 0, storageDelta: 0 }
}

/** What writing an item sets and removes */
interface ItemUpdate {
  set: Record<string, unknown>
  remove: string[]
}

function itemUpdate(item: VaultItem): ItemUpdate {
  // The server's own clock, never the client's. Older rows may still have a client-supplied
  // `metadata.modified`, but nothing reads it and new writes don't store one.
  const { modified: _clientModified, ...metadata } = item.metadata
  const modifiedAt = Date.now()
  // A snapshot supersedes the legacy payload, which nothing reads once a snapshot exists
  const removeLegacyCipher = !!item.snapshot && !item.cipher
  // Heads describe the snapshot written with them. Stale heads paired with a newer version would let
  // a client skip a snapshot it needs, so a write without heads removes them (docs/sync-design.md).
  const remove = [...(removeLegacyCipher ? ['cipher'] : []), ...(item.heads ? [] : ['heads'])]
  return {
    set: {
      metadata,
      snapshot: item.snapshot || undefined,
      cipher: item.cipher || undefined,
      heads: item.heads || undefined,
      modifiedAt,
    },
    remove,
  }
}

/** Marks an item deleted and removes its content: the snapshot, any legacy cipher and the heads */
function tombstoneUpdate(tombstone: VaultItem): ItemUpdate {
  const { set, remove } = itemUpdate(tombstone)
  return { set, remove: [...new Set([...remove, 'snapshot', 'cipher', 'heads'])] }
}

/**
 * Writes an item and bumps its version. With `unlessDeleted`, the write fails its condition on a
 * tombstone, and with `mustExist`, on an item the table doesn't have. A `baseVersion` given with
 * `unlessDeleted` also fails it on a newer version, and has the failure return the stored record. A
 * row from before versions existed has none, and takes the write.
 */
function updateItemCommand(
  tables: VaultTableNames,
  item: VaultItem,
  { set, remove }: ItemUpdate,
  { unlessDeleted = false, mustExist = false, baseVersion }: { unlessDeleted?: boolean, mustExist?: boolean } & SetItemOptions = {},
): UpdateCommand {
  const isVersionChecked = unlessDeleted && baseVersion !== undefined
  return new UpdateCommand({
    TableName: tables.items,
    Key: {
      account: item.account,
      item: item.item,
    },
    ...buildUpdateParams({
      set: {
        ...set,
        version: new RawUpdateValue('if_not_exists(#version, :zero) + :one', { ':zero': 0, ':one': 1 }),
      },
      remove,
      // Older rows may mark deletion with a top-level attribute, which the manifest also reads
      condition: unlessDeleted
        ? {
          expression: '(attribute_not_exists(#metadata.#deleted) OR #metadata.#deleted <> :true)'
            + ' AND (attribute_not_exists(#deleted) OR #deleted <> :true)'
            + (isVersionChecked ? ' AND (attribute_not_exists(#version) OR #version <= :baseVersion)' : ''),
          names: { '#deleted': 'deleted' },
          values: { ':true': true, ...(isVersionChecked ? { ':baseVersion': baseVersion } : {}) },
        }
        : mustExist
          ? { expression: 'attribute_exists(#item)', names: { '#item': 'item' } }
          : undefined,
    }),
    // The record as it was before this write, which gives both the version the write made and how
    // much it grew the item. Unlike a read, returning it costs no read capacity.
    ReturnValues: 'ALL_OLD',
    ...(isVersionChecked ? { ReturnValuesOnConditionCheckFailure: 'ALL_OLD' } : {}),
  })
}

/** The version a write made and how many bytes it added, from the record as it was before */
function writeResult(item: VaultItem, { set, remove }: ItemUpdate, response: UpdateCommandOutput): SetItemResult {
  const before = response.Attributes
  const version = (typeof before?.version === 'number' ? before.version : 0) + 1
  const after: Record<string, unknown> = { account: item.account, item: item.item, ...before, version }
  for (const [name, value] of Object.entries(set)) {
    if (value !== undefined) after[name] = value
  }
  for (const name of remove) {
    delete after[name]
  }
  const sizeBefore = before ? storedItemSize(before) : 0
  return { version, storageDelta: storedItemSize(after) - sizeBefore }
}

/**
 * Counts how many bytes the account's items take up, as `setItem` does, and stores it as the
 * account's usage, with when it was counted. It reads every item in full. A write that lands while it
 * reads may be left out of the count, which is only ever off by that write.
 */
export async function recountStorageUsage({ client, tables }: DynamoContext, { account }: BaseData): Promise<number> {
  let total = 0
  for await (const record of queryAll(client, { TableName: tables.items, ...partitionKeyCondition('account', account) })) {
    total += storedItemSize(record)
  }
  await client.send(new UpdateCommand({
    TableName: tables.accounts,
    Key: { account },
    UpdateExpression: 'SET storageBytes = :total, storageCountedAt = :now',
    ConditionExpression: 'attribute_exists(account)',
    ExpressionAttributeValues: { ':total': total, ':now': Date.now() },
  }))
  return total
}

export async function fetchManifest({ client, tables }: DynamoContext, { account }: BaseData): Promise<ManifestEntry[]> {
  const manifest: ManifestEntry[] = []
  const records = queryAll(client, {
    TableName: tables.items,
    IndexName: MANIFEST_INDEX.name,
    ...partitionKeyCondition('account', account),
    ...projection(['item', 'version', 'metadata.deleted', 'deleted', 'heads']),
  })

  for await (const record of records) {
    const itemId = readItemId(record)
    if (!itemId) continue
    manifest.push(readManifestEntry(record, itemId))
  }

  return manifest
}

export async function listItemFormats(
  { client, tables }: DynamoContext,
  { account }: BaseData,
): Promise<ItemFormatSummary[]> {
  const formats: ItemFormatSummary[] = []
  const records = queryAll(client, {
    TableName: tables.items,
    ...partitionKeyCondition('account', account),
    ...projection(['item', 'metadata.deleted', 'snapshot.iv', 'snapshot.format', 'snapshot.kver', 'cipher']),
  })

  for await (const record of records) {
    const itemId = readItemId(record)
    if (!itemId) continue
    const snapshotFormat = record.snapshot?.format
    const snapshotKver = record.snapshot?.kver
    formats.push({
      itemId,
      deleted: record.metadata?.deleted === true,
      hasSnapshot: record.snapshot !== undefined,
      ...(typeof snapshotFormat === 'number' ? { snapshotFormat } : {}),
      ...(typeof snapshotKver === 'string' ? { snapshotKver } : {}),
      hasCipher: typeof record.cipher === 'string' && record.cipher.length > 0,
    })
  }

  return formats
}

export async function fetchByIds(
  { client, tables }: DynamoContext,
  { account, itemIds }: BaseData & { itemIds: ItemId[] },
): Promise<FetchedVaultItem[]> {
  // BatchGet rejects duplicate keys
  const uniqueItemIds = Array.from(new Set(itemIds))
  const batches = chunk(uniqueItemIds, FETCH_BATCH_SIZE)

  const batchResults = await Promise.all(
    batches.map(async batch => {
      const items: VaultItem[] = []
      await sendBatchWithRetry<BatchGetCommandInput['RequestItems']>({
        request: {
          [tables.items]: {
            Keys: batch.map(itemId => ({ account, item: itemId })),
            ...ITEM_DATA_PROJECTION,
          },
        },
        commandName: 'BatchGetCommand',
        unprocessedName: 'keys',
        send: async request => {
          const response = await client.send(new BatchGetCommand({ RequestItems: request }))
          items.push(...(response.Responses?.[tables.items] ?? []) as VaultItem[])
          return response.UnprocessedKeys
        },
      })
      return items
    }),
  )

  return batchResults.flat().map(fromStoredItem)
}

/** What the manifest says of an items-table record */
function readManifestEntry(record: Record<string, unknown>, itemId: ItemId): ManifestEntry {
  const metadata = record.metadata as Partial<VaultItem['metadata']> | undefined
  const isDeleted = metadata?.deleted === true || record.deleted === true
  const version = typeof record.version === 'number' ? record.version : 1
  const heads = isDeleted ? undefined : CryptoResultSchema.safeParse(record.heads).data
  return {
    itemId,
    version,
    ...(isDeleted ? { isDeleted: true } : {}),
    ...(heads ? { heads } : {}),
  }
}

/** The item ID of an items-table record, or undefined for a record without one */
function readItemId(record: Record<string, unknown>): ItemId | undefined {
  return typeof record.item === 'string' && record.item !== '' ? record.item as ItemId : undefined
}
