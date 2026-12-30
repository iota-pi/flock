import * as Automerge from '@automerge/automerge/slim'
import { type ItemId, ItemIdSchema, settingsDocId } from '@vault/shared'
import { ACCOUNT_INDEX_DOCUMENT_ID, type BackupDocId } from '../utils/automerge'
import type { AutomergeDocStore, AutomergeIndexDocument } from './AutomergeDocStore'
import type { AutomergeIndexManager } from './AutomergeIndexManager'
import { createLogger } from '../../utils/logger'

const log = createLogger('backup')

export async function exportAllBinaries(
  docStore: AutomergeDocStore,
  indexManager: AutomergeIndexManager,
): Promise<{
  documents: Partial<Record<BackupDocId, string>>
  skipped: ItemId[]
}> {
  const exported: Partial<Record<BackupDocId, string>> = {}
  const skipped: ItemId[] = []

  for (const itemId of await indexManager.listItemIds()) {
    const handle = await docStore.findHandle(itemId, { knownToExist: true })
    if (!handle) {
      log.warn(`Skipping item ${itemId}: document could not be loaded in time`)
      skipped.push(itemId)
      continue
    }

    exported[itemId] = Automerge.save(handle.doc()).toBase64()
  }

  const indexDoc = await indexManager.getIndexSnapshot()
  const indexBinary = new TextEncoder().encode(JSON.stringify(indexDoc))
  exported[ACCOUNT_INDEX_DOCUMENT_ID] = indexBinary.toBase64()

  return { documents: exported, skipped }
}

export interface RestoreResult {
  /** Items whose doc is merged and stored */
  restored: ItemId[]
  /** Items whose doc is in the backup but couldn't be restored. Restoring the backup again is safe. */
  failed: ItemId[]
  /** Items the backup's index lists that have no doc stored here, so this device's index doesn't list them */
  leftOut: ItemId[]
}

function parseIndex(encodedIndex: string | undefined): AutomergeIndexDocument | null {
  if (!encodedIndex) return null
  try {
    const index: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(encodedIndex)))
    return index && typeof index === 'object' ? index : null
  } catch (err) {
    log.error('Failed to read the index in the backup', err)
    return null
  }
}

async function hasStoredDoc(docStore: AutomergeDocStore, itemId: ItemId): Promise<boolean> {
  try {
    return await docStore.hasDataInStorage(itemId)
  } catch (err) {
    log.warn(`Failed to check storage for ${itemId}`, err)
    return false
  }
}

/**
 * The settings document of the account that made the backup, if that's another account. Its ID names
 * that account, so here it would be an ordinary item that the app can't read.
 */
function findForeignSettingsId(backupIndex: AutomergeIndexDocument | null, accountId: string): ItemId | null {
  const source = backupIndex?.accountId
  return source && source !== accountId ? settingsDocId(source) : null
}

/**
 * Merges a backup into this device's docs and index. A crash at any point leaves no item listed without
 * its doc: each doc is changed, marked pending and stored, in the order an edit is, and the index is
 * written last. One item's failure doesn't stop the rest.
 *
 * Items with no stored doc are left out of the index. Listing one the server lacks would leave an
 * empty item that can never be pushed, and manifest sync fetches one the server has.
 *
 * A backup from another account restores every item, with its ID and history, but not that account's
 * settings document. The app restores settings itself, if the user asks, from the backup's metadata.
 *
 * @param markPending Marks an item pending, resolving once the mark is stored
 */
export async function restoreFromBinaries(
  docStore: AutomergeDocStore,
  items: Partial<Record<BackupDocId, string>>,
  indexManager: AutomergeIndexManager,
  markPending: (itemId: ItemId) => Promise<void>,
): Promise<RestoreResult> {
  const restored: ItemId[] = []
  const failed: ItemId[] = []
  const backupIndex = parseIndex(items[ACCOUNT_INDEX_DOCUMENT_ID])
  const { accountId } = await indexManager.getIndexSnapshot()
  const foreignSettingsId = findForeignSettingsId(backupIndex, accountId)

  for (const [rawItemId, encodedBinary] of Object.entries(items)) {
    if (rawItemId === ACCOUNT_INDEX_DOCUMENT_ID) continue
    const parsedItemId = ItemIdSchema.safeParse(rawItemId)
    if (!parsedItemId.success) continue
    const itemId = parsedItemId.data
    if (itemId === foreignSettingsId) continue

    try {
      await docStore.hydrateAutomergeDocumentBinary(itemId, Uint8Array.fromBase64(encodedBinary ?? ''))
      if (!docStore.readLoadedDoc(itemId)) throw new Error('The backup has no content for this item')
      // Before the doc is stored, or a crash between the two would leave changes that nothing pushes
      await markPending(itemId)
      await docStore.flushToStorage([itemId])
      restored.push(itemId)
    } catch (err) {
      log.error(`Failed to restore document for ${itemId}`, err)
      failed.push(itemId)
    }
  }

  const restoredIds = new Set(restored)
  const leftOut: ItemId[] = []
  for (const itemId of backupIndex?.itemIds ?? []) {
    if (itemId === foreignSettingsId) continue
    if (!restoredIds.has(itemId) && !await hasStoredDoc(docStore, itemId)) leftOut.push(itemId)
  }

  // Read from the merged docs, which may have been deleted since the backup, or during the restore
  const isDeleted = (itemId: ItemId) => docStore.readLoadedDoc(itemId)?.deleted === true
  const deletedIds = restored.filter(isDeleted)
  if (deletedIds.length > 0) await indexManager.removeItemIds(deletedIds)
  await indexManager.addItemIds(restored.filter(itemId => !isDeleted(itemId)))

  // Last, since what the index has by now wins: the merge can't list an item just found to be deleted,
  // or tombstone one that's live
  if (backupIndex) {
    const excluded = new Set<ItemId | null>([...leftOut, foreignSettingsId])
    await indexManager.mergeIndex({
      ...backupIndex,
      itemIds: backupIndex.itemIds?.filter(itemId => !excluded.has(itemId)),
    })
  }
  return { restored, failed, leftOut }
}
