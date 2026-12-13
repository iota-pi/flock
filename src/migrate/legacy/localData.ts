import localforage from 'localforage'
import type { ItemId } from '@vault/shared'
import {
  createAccountStore,
  getAccountDatabaseName,
  runStorageOperation,
  getSyncMetadataStorage,
  SYNC_METADATA_KEYS,
  databaseExists,
  importItemSyncRecords,
  importPendingMarks,
} from '@vault/client/worker'
import type { PersistedSyncCursors, ItemSyncRecord } from '@vault/client/worker'
import { createLogger } from 'src/utils/logger'

const log = createLogger('localData')

/**
 * Brings a device's local sync metadata from Flock's older layouts into the current one:
 * - the per-store databases used until the sync metadata database was consolidated (2026-09-14)
 * - the keys the consolidated database first used
 * - cursor arrays and numeric `lastModified` entries
 * - the whole-account `lastModified` and `syncedHeads` values, which became per-item sync records
 *   in the sync log database (level 4)
 * - the pending marks of the sync log database's `outbox` store, which moved into those records
 *   (level 4)
 * - the `manual-recovery-metadata` store and duplicate manual recovery entries
 * - manual recovery entries with a free-text `reason` rather than a kind and a detail (level 4)
 *
 * A value is copied only when the current key is missing, and the old one is removed only after
 * that, so running it again (or in two tabs) is harmless.
 */

/** Each item's sync timestamps and base version, all in one value, until level 4 */
const LAST_MODIFIED_KEY = 'lastModified'
/** Each item's server heads, all in one value, until level 4 */
const SYNCED_HEADS_KEY = 'syncedHeads'

interface ItemSyncTimestamps {
  localModifiedAt: number
  lastSnapshotAt?: number
  baseVersion?: number
}

const MANUAL_RECOVERY_STORE = 'manual-recovery-items'
const LEGACY_MANUAL_RECOVERY_META_STORE = 'manual-recovery-metadata'
/** Set once manual recovery entries are keyed by item ID with one entry per item */
const MANUAL_RECOVERY_MIGRATED_KEY = 'manualRecoveryMigrated'
const LEGACY_MANUAL_RECOVERY_MIGRATED_KEY = '__migrated_v2'

interface LegacyDatabase {
  name: string
  storePrefix: string
  key: string
}

interface LegacyMetadataValue {
  key: string
  /** The key this value had in the consolidated database before it was renamed */
  legacyKey?: string
  legacyDatabase: LegacyDatabase
  /** Converts a stored value to the current shape, or returns null if it can't be read */
  toCurrent(raw: unknown): unknown
  /** True for a value under the current key that still has a legacy shape */
  needsUpgrade?(raw: unknown): boolean
}

/**
 * Normalizes an array of [ItemId, cursor] entries into a PersistedSyncCursors object.
 * Uses an iterative loop instead of Math.max(...spread) to avoid RangeError: Maximum call stack size exceeded.
 */
export function normalizeCursors(raw: [ItemId, number][]): PersistedSyncCursors {
  let max = 0
  const retries: [ItemId, number][] = []

  for (const entry of raw) {
    if (Array.isArray(entry) && entry.length >= 2) {
      const [itemId, c] = entry
      if (typeof c === 'number' && Number.isFinite(c) && c >= 0) {
        if (c > max) {
          max = c
        }
        retries.push([itemId, c])
      }
    }
  }

  return {
    globalCursor: max,
    retries,
  }
}

function hasNumericTimestamp(raw: unknown): boolean {
  return Array.isArray(raw) && raw.some(entry => Array.isArray(entry) && typeof entry[1] === 'number')
}

function upgradeTimestamps(raw: unknown): [ItemId, ItemSyncTimestamps][] | null {
  if (!Array.isArray(raw)) return null
  return (raw as [ItemId, number | ItemSyncTimestamps][]).map(([itemId, value]) => (
    typeof value === 'number'
      ? [itemId, { localModifiedAt: value, lastSnapshotAt: value, baseVersion: 0 }]
      : [itemId, value]
  ))
}

const LEGACY_METADATA_VALUES: LegacyMetadataValue[] = [
  {
    key: SYNC_METADATA_KEYS.CURSORS,
    legacyKey: 'cursorByItemId',
    legacyDatabase: { name: 'flock-sync-cursors', storePrefix: 'cursors', key: 'cursorByItemId' },
    toCurrent: raw => {
      if (Array.isArray(raw)) return normalizeCursors(raw as [ItemId, number][])
      if (raw && typeof raw === 'object' && 'globalCursor' in raw) return raw
      return null
    },
    needsUpgrade: raw => Array.isArray(raw),
  },
  {
    key: SYNC_METADATA_KEYS.INDEX_DOC,
    legacyDatabase: { name: 'flock-item-metadata', storePrefix: 'index', key: 'indexDoc' },
    toCurrent: raw => raw,
  },
  {
    key: LAST_MODIFIED_KEY,
    legacyKey: 'lastModifiedByItemId',
    legacyDatabase: { name: 'flock-sync-last-modified', storePrefix: 'last-modified', key: 'lastModifiedByItemId' },
    toCurrent: upgradeTimestamps,
    needsUpgrade: hasNumericTimestamp,
  },
  {
    key: SYNCED_HEADS_KEY,
    legacyKey: 'syncedHeadsByDocId',
    legacyDatabase: { name: 'flock-sync-synced-heads', storePrefix: 'synced-heads', key: 'syncedHeadsByDocId' },
    toCurrent: raw => (Array.isArray(raw) ? raw : null),
  },
]

function isPresent(value: unknown): boolean {
  return value !== null && value !== undefined
}

function openLegacyDatabase(database: LegacyDatabase, accountId: string): LocalForage {
  return localforage.createInstance({ name: database.name, storeName: `${database.storePrefix}-${accountId}` })
}

/**
 * Reads a value from its per-store database, or returns null. Failures are logged rather than
 * thrown, so a broken legacy database can't stop the worker from starting.
 */
async function readLegacyDatabase(
  value: LegacyMetadataValue,
  accountId: string,
): Promise<{ current: unknown, store: LocalForage } | null> {
  try {
    if (!(await databaseExists(value.legacyDatabase.name))) return null
    const store = openLegacyDatabase(value.legacyDatabase, accountId)
    const raw = await store.getItem<unknown>(value.legacyDatabase.key)
    const current = isPresent(raw) ? value.toCurrent(raw) : null
    return isPresent(current) ? { current, store } : null
  } catch (error) {
    log.warn(`Failed to read legacy database ${value.legacyDatabase.name}`, error)
    return null
  }
}

async function migrateMetadataValue(value: LegacyMetadataValue, accountId: string): Promise<void> {
  const metadata = getSyncMetadataStorage(accountId)
  const existing = await metadata.getItem<unknown>(value.key)
  if (isPresent(existing)) {
    if (value.needsUpgrade?.(existing)) {
      const upgraded = value.toCurrent(existing)
      if (isPresent(upgraded)) {
        await runStorageOperation(() => metadata.setItem(value.key, upgraded))
      }
    }
    if (value.legacyKey) {
      await runStorageOperation(() => metadata.removeItem(value.legacyKey!))
    }
    return
  }

  if (value.legacyKey) {
    const raw = await metadata.getItem<unknown>(value.legacyKey)
    const current = isPresent(raw) ? value.toCurrent(raw) : null
    if (isPresent(current)) {
      await runStorageOperation(() => metadata.setItem(value.key, current))
      await runStorageOperation(() => metadata.removeItem(value.legacyKey!))
      return
    }
  }

  const legacy = await readLegacyDatabase(value, accountId)
  if (legacy) {
    await runStorageOperation(() => metadata.setItem(value.key, legacy.current))
    await runStorageOperation(() => legacy.store.removeItem(value.legacyDatabase.key)).catch(error => {
      log.warn(`Failed to remove legacy value from ${value.legacyDatabase.name}`, error)
    })
  }
}

function isHeads(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(head => typeof head === 'string')
}

/**
 * Builds the per-item sync records from the whole-account values. An item was waiting for a snapshot
 * when it was modified after its last one, which the records keep as its dirty flag.
 */
export function toItemSyncRecords(timestamps: unknown, syncedHeads: unknown): ItemSyncRecord[] {
  const records = new Map<ItemId, ItemSyncRecord>()
  const recordFor = (itemId: ItemId): ItemSyncRecord => {
    let record = records.get(itemId)
    if (!record) {
      record = { itemId }
      records.set(itemId, record)
    }
    return record
  }

  for (const entry of Array.isArray(timestamps) ? timestamps : []) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[1] || typeof entry[1] !== 'object') continue
    const [itemId, { localModifiedAt, lastSnapshotAt, baseVersion }] = entry as [ItemId, Partial<ItemSyncTimestamps>]
    const record = recordFor(itemId)
    if (typeof baseVersion === 'number' && baseVersion > 0) record.baseVersion = baseVersion
    if (typeof localModifiedAt === 'number' && localModifiedAt > (lastSnapshotAt ?? 0)) record.dirty = true
  }

  for (const entry of Array.isArray(syncedHeads) ? syncedHeads : []) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !isHeads(entry[1])) continue
    recordFor(entry[0] as ItemId).serverHeads = entry[1]
  }

  return Array.from(records.values()).filter(record => Object.keys(record).length > 1)
}

/** Moves the whole-account values into per-item sync records, then removes them */
async function migrateItemSyncRecords(accountId: string): Promise<void> {
  const metadata = getSyncMetadataStorage(accountId)
  const timestamps = await metadata.getItem<unknown>(LAST_MODIFIED_KEY)
  const syncedHeads = await metadata.getItem<unknown>(SYNCED_HEADS_KEY)
  if (!isPresent(timestamps) && !isPresent(syncedHeads)) return

  await importItemSyncRecords(accountId, toItemSyncRecords(timestamps, syncedHeads))
  await runStorageOperation(async () => {
    await metadata.removeItem(LAST_MODIFIED_KEY)
    await metadata.removeItem(SYNCED_HEADS_KEY)
  })
}

function getLegacyManualRecoveryMetaStorage(accountId: string): LocalForage {
  return createAccountStore(LEGACY_MANUAL_RECOVERY_META_STORE, accountId, {
    name: getAccountDatabaseName(MANUAL_RECOVERY_STORE, accountId),
  })
}

interface StoredManualRecoveryEntry {
  id: string
  itemId: ItemId
  reason: string
  createdAt: number
  kind?: unknown
}

/** Keys manual recovery entries by item ID, merging duplicates for the same item */
async function migrateManualRecoveryEntries(accountId: string): Promise<void> {
  const metadata = getSyncMetadataStorage(accountId)
  if (await metadata.getItem<boolean>(MANUAL_RECOVERY_MIGRATED_KEY)) {
    return
  }

  try {
    const legacyMetaStorage = getLegacyManualRecoveryMetaStorage(accountId)
    const legacyMigrated = await legacyMetaStorage.getItem<boolean>(LEGACY_MANUAL_RECOVERY_MIGRATED_KEY)
    if (legacyMigrated) {
      await runStorageOperation(() => metadata.setItem(MANUAL_RECOVERY_MIGRATED_KEY, true))
      await runStorageOperation(() => legacyMetaStorage.clear()).catch(() => {})
      return
    }
  } catch {
    // Ignore legacy metadata store lookup errors
  }

  const storage = createAccountStore(MANUAL_RECOVERY_STORE, accountId)
  const keys = await storage.keys()
  const entriesByItemId = new Map<ItemId, StoredManualRecoveryEntry[]>()
  const keysToRemove = new Set<string>()

  for (const key of keys) {
    const value = await storage.getItem<StoredManualRecoveryEntry>(key)
    if (value && typeof value === 'object' && typeof value.itemId === 'string') {
      const list = entriesByItemId.get(value.itemId) ?? []
      list.push(value)
      entriesByItemId.set(value.itemId, list)
      if (key !== value.itemId) {
        keysToRemove.add(key)
      }
    } else {
      keysToRemove.add(key)
    }
  }

  for (const [itemId, entries] of entriesByItemId.entries()) {
    if (entries.length === 1) {
      const single = entries[0]
      const newItem: StoredManualRecoveryEntry = {
        ...single,
        id: itemId,
      }
      await runStorageOperation(() => storage.setItem(itemId, newItem))
    } else {
      // Sort chronologically ascending to preserve order of reasons
      entries.sort((a, b) => a.createdAt - b.createdAt)
      const uniqueReasons: string[] = []
      for (const entry of entries) {
        if (entry.reason && typeof entry.reason === 'string') {
          const trimmed = entry.reason.trim()
          if (trimmed && !uniqueReasons.includes(trimmed)) {
            uniqueReasons.push(trimmed)
          }
        }
      }
      const combinedReason = uniqueReasons.join('; ') || 'Manual recovery required'
      const latestCreatedAt = Math.max(...entries.map(e => e.createdAt || 0))

      const mergedEntry: StoredManualRecoveryEntry = {
        id: itemId,
        itemId,
        reason: combinedReason,
        createdAt: latestCreatedAt > 0 ? latestCreatedAt : Date.now(),
      }
      await runStorageOperation(() => storage.setItem(itemId, mergedEntry))
    }
  }

  for (const key of keysToRemove) {
    await runStorageOperation(() => storage.removeItem(key))
  }

  await runStorageOperation(() => metadata.setItem(MANUAL_RECOVERY_MIGRATED_KEY, true))

  try {
    await runStorageOperation(() => getLegacyManualRecoveryMetaStorage(accountId).clear())
  } catch {
    // Ignore cleanup error
  }
}

/**
 * Infers the kind of a manual recovery entry stored before kinds existed, from its free-text reason
 */
function inferManualRecoveryKind(reason: string): string {
  const text = reason.toLowerCase()
  if (text.includes('exceeds') && text.includes('kb limit')) return 'oversized'
  if (text.includes('snapshot failure:') || text.includes('re-encryption')) return 'snapshotFailure'
  if (
    text.includes('corrupted branches:')
    || text.includes('automated recovery is unavailable')
    || text.includes('decrypt')
    || text.includes('failed to parse')
  ) {
    return 'pullDecryption'
  }
  return 'unknown'
}

/**
 * Rewrites the manual recovery entries stored before 2026-11-15, which hold a free-text `reason`
 * rather than a kind and a fixed detail. The store isn't sealed, and a reason can quote decrypted
 * content, so it's removed. The kind decides which later quarantines may replace the entry, so an
 * entry without one gets the kind its reason implies.
 */
async function rewriteManualRecoveryReasons(accountId: string): Promise<void> {
  const storage = createAccountStore(MANUAL_RECOVERY_STORE, accountId)
  for (const key of await storage.keys()) {
    const value = await storage.getItem<Record<string, unknown>>(key)
    if (!value || typeof value !== 'object' || !('reason' in value)) continue
    const { reason, ...rest } = value
    const kind = typeof rest.kind === 'string'
      ? rest.kind
      : inferManualRecoveryKind(typeof reason === 'string' ? reason : '')
    await runStorageOperation(() => storage.setItem(key, {
      ...rest,
      kind,
      detail: rest.detail ?? { code: 'unspecified' },
    }))
  }
}

/** The sync worker's `migrateLocalData` hook. Errors from the current stores propagate. */
export async function migrateLegacyLocalData(accountId: string): Promise<void> {
  for (const value of LEGACY_METADATA_VALUES) {
    await migrateMetadataValue(value, accountId)
  }
  // After the values above, which bring older layouts into the keys it reads
  await migrateItemSyncRecords(accountId)
  await importPendingMarks(accountId)
  await migrateManualRecoveryEntries(accountId)
  // After the merge above, which keeps reasons
  await rewriteManualRecoveryReasons(accountId)
}

/** Removes the account's data in legacy local stores. Run after the sync worker has shut down. */
export async function clearLegacyLocalData(accountId: string): Promise<void> {
  if (!accountId) return

  await Promise.allSettled([
    ...LEGACY_METADATA_VALUES.map(async ({ legacyDatabase }) => {
      try {
        if (!(await databaseExists(legacyDatabase.name))) return
        const store = openLegacyDatabase(legacyDatabase, accountId)
        await runStorageOperation(() => store.clear())
      } catch (error) {
        log.warn(`Error clearing legacy store ${legacyDatabase.name}:`, error)
      }
    }),
    runStorageOperation(() => getLegacyManualRecoveryMetaStorage(accountId).clear()).catch(error => {
      log.warn('Error clearing legacy manual recovery metadata:', error)
    }),
  ])
}
