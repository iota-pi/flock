import type { ItemId } from '@vault/shared'
import { KeyValueStore } from '../utils/KeyValueStore'
import { getVaultStorageNames } from './storageNames'

const STORE_NAME = 'sync-metadata'

/** The keys of the account's sync metadata database. Names never change. */
export const SYNC_METADATA_KEYS = {
  CURSORS: 'cursors',
  INDEX_DOC: 'indexDoc',
  /** The index sealed with the device storage key (see IndexStore) */
  INDEX_DOC_SEALED: 'indexDocSealed',
  /** No longer used, but reserved: builds before 2026-12-18 set it once they had rewritten every snapshot */
  SNAPSHOTS_DOC_BOUND: 'snapshotsDocBound',
  /** The app's data version this device's local data has been migrated to (see DataVersionTracker) */
  DEVICE_DATA_VERSION: 'deviceDataVersion',
  /** When this device last completed a sync with the server (see SyncProgressTracker) */
  LAST_SYNCED_AT: 'lastSyncedAt',
  /** The highest log seq this device has processed (see SyncLogPuller) */
  LOG_CURSOR: 'logCursor',
  /** The server's clock at this device's last pull that reached the end of the log */
  LOG_LAST_PULL_AT: 'logLastPullAt',
  /** Set once this device has reset its sync state for the sync log (see `resetSyncState`) */
  FIRST_START_RESET: 'firstStartReset',
  /** Unused: set once first start had reconciled with the server. Kept because names never change. */
  FIRST_START_SYNCED: 'firstStartSynced',
  /** Set once the write-ahead log that older builds kept has been cleared (see `hasFinishedSyncReset`) */
  WAL_CLEARED: 'walCleared',
} as const

/** The cursors older builds kept under `SYNC_METADATA_KEYS.CURSORS`, which the sync reset clears */
export interface PersistedSyncCursors {
  globalCursor: number
  retries?: [ItemId, number][]
}

/**
 * The account's sync metadata store, which holds every key in `SYNC_METADATA_KEYS`. Whoever creates it
 * closes it: a sync session keeps one until it ends, and everything in the session shares it.
 */
export function createSyncMetadataStore(accountId: string): KeyValueStore {
  const name = `${getVaultStorageNames().accountPrefixes.syncMetadataDatabase}${accountId}`
  return new KeyValueStore(name, STORE_NAME, 'sync metadata database')
}

/** Clears the account's sync metadata, for the page (see `KeyValueStore.clearAndClose`) */
export async function clearSyncMetadataStorage(accountId: string): Promise<void> {
  if (!accountId || typeof indexedDB === 'undefined') return
  await createSyncMetadataStore(accountId).clearAndClose()
}
