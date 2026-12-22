import type { ItemId } from '@vault/shared'
import { SYNC_LOG_STORES } from '../../shared/syncLogStorage'
import { SyncLogDatabase } from './SyncLogDatabase'

/** Why the last push skipped an item */
export type PendingBlockReason = 'snapshotOnly' | 'unloadable'

/**
 * An item's pending mark: it may have changes after its server heads. A new mark gets a new tick, so
 * a push never clears an edit it didn't send.
 */
export interface PendingMark {
  tick: number
  /**
   * When the item first had changes waiting, kept by later marks, so an item that stays stuck shows
   * its age however often it's edited. The migration app dates marks from builds before it existed
   * (`importPendingMarks`).
   */
  createdAt: number
  /** Why the last push skipped the item, kept on the mark so it can be counted */
  blocked?: PendingBlockReason
}

export function createTick(): number {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)
}

/** A new mark for an item, keeping when an earlier one first had changes waiting and why a push skipped it */
export function renewPendingMark(current: PendingMark | undefined, now: number): PendingMark {
  return { ...current, tick: createTick(), createdAt: Math.min(current?.createdAt ?? now, now) }
}

/**
 * What this device knows of an item's copy on the server, one record per item in the sync log
 * database. Each writer changes only its own fields, in one transaction, so tabs never race on a
 * shared value and a save never rewrites other items.
 */
export interface ItemSyncRecord {
  itemId: ItemId
  /** Heads whose every ancestor is on the server, in the log or in the item's snapshot (see ItemSyncState) */
  serverHeads?: string[]
  /** The server version of the latest snapshot this device uploaded or merged (sync rule 8) */
  baseVersion?: number
  /**
   * Set while the local doc may lack what only the server's snapshot holds, so this device mustn't
   * replace that snapshot (see ItemSyncState.isAwaitingSnapshot). Each setting gets a new tick. Like
   * the pending mark, it's written at once. Builds before it existed ignore it, and keep it.
   */
  awaitingSnapshot?: number
  /** Set while the item owes the server a snapshot (see ItemSyncState.markDirty) */
  dirty?: true
  /** Set while only a snapshot can deliver the item's changes, which the server refused in the log */
  snapshotOnly?: true
  /**
   * When this device first pulled changes to the item that no snapshot has confirmed yet (rule S2 of
   * snapshot coverage)
   */
  pulledAt?: number
  /**
   * Set while the item may have changes the server lacks (see ItemSyncState.markPending). Unlike the
   * other fields it's written at once, not by the debounced save.
   */
  pending?: PendingMark
}

type ItemSyncRecordsDatabase = Pick<SyncLogDatabase, 'getAll' | 'update'>

/** Reads every item's record */
export async function readItemSyncRecords(db: Pick<SyncLogDatabase, 'getAll'>): Promise<ItemSyncRecord[]> {
  return db.getAll<ItemSyncRecord>(SYNC_LOG_STORES.items)
}

/**
 * Rewrites the records of `itemIds` with what `change` makes of each, in one transaction. `change`
 * gets an empty record for an item that has none.
 */
export async function updateItemSyncRecords(
  db: ItemSyncRecordsDatabase,
  itemIds: ItemId[],
  change: (record: ItemSyncRecord) => ItemSyncRecord,
): Promise<void> {
  await db.update<ItemSyncRecord>(
    SYNC_LOG_STORES.items,
    itemIds,
    (current, key) => change(current ?? { itemId: key as ItemId }),
  )
}

/**
 * Forgets every item's server heads and marks `pendingItemIds` pending, keeping the rest of each
 * record, in one transaction (see `resetSyncState`)
 */
export async function resetServerHeads(
  db: ItemSyncRecordsDatabase,
  pendingItemIds: ItemId[],
  now = Date.now(),
): Promise<void> {
  const withHeads = (await readItemSyncRecords(db)).filter(record => record.serverHeads !== undefined)
  const pending = new Set(pendingItemIds)
  const itemIds = Array.from(new Set([...pendingItemIds, ...withHeads.map(record => record.itemId)]))
  await updateItemSyncRecords(db, itemIds, ({ serverHeads: _, ...rest }) => (
    pending.has(rest.itemId) ? { ...rest, pending: renewPendingMark(rest.pending, now) } : rest
  ))
}

/**
 * Adds records from an older layout, for the app's `migrateLocalData` hook. A field an item's record
 * already has wins, since nothing older than the record can be newer: base versions keep the higher,
 * an item stays dirty if either says so, and an unconfirmed pull keeps the earlier time.
 */
export async function importItemSyncRecords(accountId: string, records: ItemSyncRecord[]): Promise<void> {
  if (records.length === 0) return
  const byId = new Map(records.map(record => [record.itemId, record]))
  const db = new SyncLogDatabase(accountId)
  try {
    await updateItemSyncRecords(db, Array.from(byId.keys()), current => {
      const imported = byId.get(current.itemId)!
      const baseVersion = Math.max(current.baseVersion ?? 0, imported.baseVersion ?? 0)
      const serverHeads = current.serverHeads ?? imported.serverHeads
      const pulledAt = Math.min(current.pulledAt ?? Infinity, imported.pulledAt ?? Infinity)
      return {
        ...current,
        ...(serverHeads ? { serverHeads } : {}),
        ...(baseVersion > 0 ? { baseVersion } : {}),
        ...(current.dirty || imported.dirty ? { dirty: true } : {}),
        ...(Number.isFinite(pulledAt) ? { pulledAt } : {}),
      }
    })
  } finally {
    await db.close()
  }
}

/** A pending mark as the outbox stored it. Builds before marks had an age wrote it without `createdAt`. */
interface OutboxMark {
  itemId: ItemId
  tick: number
  createdAt?: number
  blocked?: PendingBlockReason
}

function isOutboxMark(value: unknown): value is OutboxMark {
  const mark = value as Partial<OutboxMark> | null
  return typeof mark?.itemId === 'string' && typeof mark.tick === 'number'
}

/**
 * Moves the pending marks of the `outbox` store, where builds before level 4 kept them, into each
 * item's record, for the app's `migrateLocalData` hook. It empties the outbox in the same
 * transaction, so running it again does nothing. A mark the record already has keeps its tick, with
 * the earlier `createdAt`, and a mark from before marks had an age is dated from now.
 *
 * The builds that wrote the outbox open the database at version 1, which they can't once this has
 * opened it at 3, so none writes a mark after this. The `outbox` store can go when level 4 is retired.
 */
export async function importPendingMarks(accountId: string, now = Date.now()): Promise<void> {
  const db = new SyncLogDatabase(accountId)
  try {
    await db.migrateFromReserved(SYNC_LOG_STORES.outbox, SYNC_LOG_STORES.items, (outbox, items) => {
      const marks = outbox.getAll()
      marks.onsuccess = () => {
        for (const mark of (marks.result as unknown[]).filter(isOutboxMark)) {
          const current = items.get(mark.itemId) as IDBRequest<ItemSyncRecord | undefined>
          current.onsuccess = () => {
            const record = current.result ?? { itemId: mark.itemId }
            const createdAt = Math.min(record.pending?.createdAt ?? Infinity, mark.createdAt ?? now)
            const pending: PendingMark = record.pending
              ? { ...record.pending, createdAt }
              : { tick: mark.tick, createdAt, ...(mark.blocked ? { blocked: mark.blocked } : {}) }
            items.put({ ...record, pending })
          }
        }
        outbox.clear()
      }
    })
  } finally {
    await db.close()
  }
}
