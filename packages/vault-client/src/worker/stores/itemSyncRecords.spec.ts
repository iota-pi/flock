import { IDBFactory } from 'fake-indexeddb'
import type { ItemId } from '@vault/shared'
import { getSyncLogDatabaseName, SYNC_LOG_STORES } from '../../shared/syncLogStorage'
import { SyncLogDatabase } from './SyncLogDatabase'
import {
  importItemSyncRecords,
  importPendingMarks,
  readItemSyncRecords,
  renewPendingMark,
  resetServerHeads,
  updateItemSyncRecords,
  type ItemSyncRecord,
} from './itemSyncRecords'

const ITEM_1 = 'item-1' as ItemId
const ITEM_2 = 'item-2' as ItemId

describe('item sync records', () => {
  let db: SyncLogDatabase

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    db = new SyncLogDatabase('account-1')
  })

  afterEach(async () => {
    await db.close()
  })

  it('updates each item from its current record, or an empty one', async () => {
    await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, baseVersion: 2 })

    await updateItemSyncRecords(db, [ITEM_1, ITEM_2], record => ({ ...record, dirty: true }))

    expect(await readItemSyncRecords(db)).toEqual([
      { itemId: ITEM_1, baseVersion: 2, dirty: true },
      { itemId: ITEM_2, dirty: true },
    ])
  })

  it('clears server heads and marks the given items pending, keeping the rest of each record', async () => {
    const ITEM_3 = 'item-3' as ItemId
    await db.put(
      SYNC_LOG_STORES.items,
      { itemId: ITEM_1, serverHeads: ['a'], baseVersion: 3 },
      { itemId: ITEM_2, dirty: true, pending: { tick: 1, createdAt: 100, blocked: 'unloadable' } },
    )

    await resetServerHeads(db, [ITEM_2, ITEM_3], 500)

    const [first, second, third] = await readItemSyncRecords(db)
    expect(first).toEqual({ itemId: ITEM_1, baseVersion: 3 })
    expect(second).toEqual({
      itemId: ITEM_2,
      dirty: true,
      pending: { tick: expect.any(Number), createdAt: 100, blocked: 'unloadable' },
    })
    expect(second.pending?.tick).not.toBe(1)
    expect(third).toEqual({ itemId: ITEM_3, pending: { tick: expect.any(Number), createdAt: 500 } })
  })

  it('renews a mark with a new tick, keeping its age and why a push skipped it', () => {
    const renewed = renewPendingMark({ tick: 1, createdAt: 100, blocked: 'snapshotOnly' }, 500)

    expect(renewed).toEqual({ tick: expect.any(Number), createdAt: 100, blocked: 'snapshotOnly' })
    expect(renewed.tick).not.toBe(1)
    expect(renewPendingMark(undefined, 500)).toEqual({ tick: expect.any(Number), createdAt: 500 })
  })

  describe('importItemSyncRecords', () => {
    const stored = () => readItemSyncRecords(db)

    it('adds records for items that have none', async () => {
      await importItemSyncRecords('account-1', [
        { itemId: ITEM_1, serverHeads: ['h'], baseVersion: 2, dirty: true },
      ])

      expect(await stored()).toEqual([{ itemId: ITEM_1, serverHeads: ['h'], baseVersion: 2, dirty: true }])
    })

    it('keeps what an existing record has: its heads, the higher version, and either dirty flag', async () => {
      const existing: ItemSyncRecord[] = [
        { itemId: ITEM_1, serverHeads: ['newer'], baseVersion: 5 },
        { itemId: ITEM_2, baseVersion: 1, dirty: true },
      ]
      await db.put(SYNC_LOG_STORES.items, ...existing)

      await importItemSyncRecords('account-1', [
        { itemId: ITEM_1, serverHeads: ['older'], baseVersion: 3, dirty: true },
        { itemId: ITEM_2, serverHeads: ['h2'], baseVersion: 4 },
      ])

      expect(await stored()).toEqual([
        { itemId: ITEM_1, serverHeads: ['newer'], baseVersion: 5, dirty: true },
        { itemId: ITEM_2, serverHeads: ['h2'], baseVersion: 4, dirty: true },
      ])
    })

    it('keeps an item snapshot-only if either says so, and the earlier unconfirmed pull', async () => {
      await db.put(
        SYNC_LOG_STORES.items,
        { itemId: ITEM_1, snapshotOnly: true, pulledAt: 300 },
        { itemId: ITEM_2, pulledAt: 100 },
      )

      await importItemSyncRecords('account-1', [
        { itemId: ITEM_1, pulledAt: 200 },
        { itemId: ITEM_2, snapshotOnly: true },
        { itemId: 'item-3' as ItemId, pulledAt: 50 },
      ])

      expect(await stored()).toEqual([
        { itemId: ITEM_1, snapshotOnly: true, pulledAt: 200 },
        { itemId: ITEM_2, snapshotOnly: true, pulledAt: 100 },
        { itemId: 'item-3', pulledAt: 50 },
      ])
    })

    it('does nothing without records', async () => {
      await importItemSyncRecords('account-1', [])

      expect(await stored()).toEqual([])
    })
  })

  describe('importPendingMarks', () => {
    /** Creates the database as a build before level 4 left it, with its outbox */
    async function createOutbox(...marks: object[]): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(getSyncLogDatabaseName('account-1'), 1)
        request.onupgradeneeded = () => {
          for (const store of ['outbox', 'parked', 'first-start', 'snapshot-rechecks', 'unconfirmed-pulls']) {
            request.result.createObjectStore(store, { keyPath: store === 'parked' ? 'seq' : 'itemId' })
          }
        }
        request.onsuccess = () => {
          const opened = request.result
          const transaction = opened.transaction('outbox', 'readwrite')
          for (const mark of marks) {
            transaction.objectStore('outbox').put(mark)
          }
          transaction.oncomplete = () => {
            opened.close()
            resolve()
          }
        }
        request.onerror = () => reject(request.error)
      })
    }

    async function readOutbox(): Promise<unknown[]> {
      let marks: unknown[] = []
      await db.migrateFromReserved(SYNC_LOG_STORES.outbox, SYNC_LOG_STORES.items, outbox => {
        const request = outbox.getAll()
        request.onsuccess = () => {
          marks = request.result
        }
      })
      return marks
    }

    it('moves each mark into its record, dating marks from before marks had an age, and empties the outbox', async () => {
      await createOutbox(
        { itemId: ITEM_1, tick: 1, blocked: 'unloadable' },
        { itemId: ITEM_2, tick: 2, createdAt: 1_000 },
      )

      await importPendingMarks('account-1', 7_000)

      expect(await readItemSyncRecords(db)).toEqual([
        { itemId: ITEM_1, pending: { tick: 1, createdAt: 7_000, blocked: 'unloadable' } },
        { itemId: ITEM_2, pending: { tick: 2, createdAt: 1_000 } },
      ])
      expect(await readOutbox()).toEqual([])
    })

    it("keeps a record's own mark, with the earlier age, and the rest of the record", async () => {
      await createOutbox({ itemId: ITEM_1, tick: 1, createdAt: 1_000 }, { itemId: ITEM_2, tick: 2, createdAt: 9_000 })
      await db.put(
        SYNC_LOG_STORES.items,
        { itemId: ITEM_1, baseVersion: 4, pending: { tick: 5, createdAt: 3_000 } },
        { itemId: ITEM_2, dirty: true, pending: { tick: 6, createdAt: 3_000, blocked: 'snapshotOnly' } },
      )

      await importPendingMarks('account-1', 7_000)

      expect(await readItemSyncRecords(db)).toEqual([
        { itemId: ITEM_1, baseVersion: 4, pending: { tick: 5, createdAt: 1_000 } },
        { itemId: ITEM_2, dirty: true, pending: { tick: 6, createdAt: 3_000, blocked: 'snapshotOnly' } },
      ])
    })

    it('skips a malformed mark, and does nothing when run again', async () => {
      await createOutbox({ itemId: ITEM_1, tick: 1, createdAt: 1_000 }, { itemId: ITEM_2 })

      await importPendingMarks('account-1', 7_000)
      await importPendingMarks('account-1', 8_000)

      expect(await readItemSyncRecords(db)).toEqual([{ itemId: ITEM_1, pending: { tick: 1, createdAt: 1_000 } }])
      expect(await readOutbox()).toEqual([])
    })

    it('does nothing for a database without an outbox', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, dirty: true })

      await importPendingMarks('account-1', 7_000)

      expect(await readItemSyncRecords(db)).toEqual([{ itemId: ITEM_1, dirty: true }])
    })
  })
})
