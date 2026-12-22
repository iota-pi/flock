import type { Mock } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { MAX_INCREMENTAL_MESSAGE_BYTES, MAX_ITEM_SIZE_BYTES, type ItemId } from '@vault/shared'
import { ChangeOutbox, type ChangeOutboxDeps } from './ChangeOutbox'
import type { LogExchange } from './LogExchange'
import { ItemSyncState } from './ItemSyncState'
import { SyncLogDatabase } from './stores/SyncLogDatabase'
import { readItemSyncRecords, type ItemSyncRecord, type PendingMark } from './stores/itemSyncRecords'
import { SyncSessionState } from './SyncSessionState'
import * as compressChangeModule from './utils/compressChange'
import { SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { SYNC_BATCH_SIZES, SYNC_TIMEOUTS } from '../shared/syncConfig'
import type { KeyProvider } from '../keys/Keyring'

type AnyMock = Mock<(...args: any[]) => any>

const ITEM = 'item-1' as ItemId
/** The poll's signal, which every push needs */
const signal = new AbortController().signal

function bytes(length: number): Uint8Array {
  return new Uint8Array(length).fill(1)
}

describe('ChangeOutbox', () => {
  let db: SyncLogDatabase
  let session: SyncSessionState
  let itemSyncState: ItemSyncState
  let docStore: { [K in keyof ChangeOutboxDeps['docStore']]: AnyMock }
  let exchange: Mock<LogExchange>
  let encryptBytes: AnyMock
  let markSnapshotOnly: AnyMock
  let quarantineOversized: AnyMock
  let onMarked: AnyMock
  let onAcknowledged: AnyMock
  let now: number
  let outbox: ChangeOutbox

  /** The items pending in memory, checking that their stored records agree */
  async function listPending(): Promise<ItemId[]> {
    const stored = (await readItemSyncRecords(db)).filter(record => record.pending).map(record => record.itemId)
    const inMemory = itemSyncState.listPending()
    expect([...stored].sort()).toEqual([...inMemory].sort())
    return inMemory
  }

  async function storedMark(itemId: ItemId): Promise<PendingMark | undefined> {
    return (await db.get<ItemSyncRecord>(SYNC_LOG_STORES.items, itemId))?.pending
  }

  /** The server acknowledges every row */
  const acknowledge: LogExchange = async (push, onResults) => {
    await onResults(push.map((message, index) => ({ itemId: message.itemId, seq: index + 1 })))
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    db = new SyncLogDatabase('account-1')
    session = new SyncSessionState()
    itemSyncState = new ItemSyncState({ db, session, now: () => now })
    docStore = {
      readChangesSince: vi.fn().mockResolvedValue({ changes: [bytes(10)], heads: ['head-2'] }),
      hasDataInStorage: vi.fn().mockResolvedValue(true),
      flushToStorage: vi.fn().mockResolvedValue(undefined),
    }
    exchange = vi.fn(acknowledge)
    encryptBytes = vi.fn(async (data: Uint8Array) => ({ iv: 'iv', cipher: 'c'.repeat(data.byteLength), kver: '1', format: 2 }))
    // As the schedule's does, which also makes the snapshot due
    markSnapshotOnly = vi.fn((itemId: ItemId) => itemSyncState.setSnapshotOnly(itemId))
    quarantineOversized = vi.fn().mockResolvedValue(true)
    onMarked = vi.fn()
    // As the context's does, through the snapshot schedule
    onAcknowledged = vi.fn((itemId: ItemId) => itemSyncState.markDirty(itemId))
    now = 1_000
    outbox = new ChangeOutbox({
      docStore: docStore as unknown as ChangeOutboxDeps['docStore'],
      keys: { encryptBytes } as unknown as KeyProvider,
      session,
      itemSyncState,
      exchange,
      snapshotSchedule: { markSnapshotOnly },
      oversizedItems: { quarantine: quarantineOversized },
      onMarked,
      onAcknowledged,
      now: () => now,
    })
  })

  afterEach(async () => {
    await itemSyncState.shutdown({ clearLocalData: true })
    await db.close()
  })

  it('marks an item pending and asks for a push', async () => {
    await outbox.mark(ITEM)

    expect(await listPending()).toEqual([ITEM])
    expect(itemSyncState.isPending(ITEM)).toBe(true)
    expect(onMarked).toHaveBeenCalledTimes(1)
  })

  // An edit can land while the engine stops, and the Repo stores its doc as it closes
  it('marks an item while the session shuts down, and rejects once the database has closed', async () => {
    session.markShutdown()
    await outbox.mark(ITEM)
    expect(await storedMark(ITEM)).toBeDefined()

    await db.close()
    await expect(outbox.mark('item-2' as ItemId)).rejects.toThrow('closed')
  })

  describe('mark age', () => {
    it('keeps when an item first had changes waiting, however often it is marked again', async () => {
      await outbox.mark(ITEM)
      const first = await storedMark(ITEM)
      now = 5_000

      await outbox.markAll([ITEM])

      const second = await storedMark(ITEM)
      expect(second?.createdAt).toBe(1_000)
      expect(second?.tick).not.toBe(first?.tick)
      expect(itemSyncState.listPendingMarks().get(ITEM)).toEqual(second)
    })
  })

  describe('why a push skipped an item', () => {
    it('records an item only a snapshot can deliver, once', async () => {
      await outbox.mark(ITEM)
      itemSyncState.setSnapshotOnly(ITEM)
      const update = vi.spyOn(db, 'update')

      await outbox.pushPending(signal)
      await outbox.pushPending(signal)

      expect((await storedMark(ITEM))?.blocked).toBe('snapshotOnly')
      const blockedWrites = update.mock.calls.filter(([, keys]) => keys.includes(ITEM))
      expect(blockedWrites).toHaveLength(1)
    })

    it('records a doc that exists but will not load', async () => {
      docStore.readChangesSince.mockResolvedValue(null)
      await outbox.mark(ITEM)

      await outbox.pushPending(signal)

      expect((await storedMark(ITEM))?.blocked).toBe('unloadable')
    })
  })

  it('reports no read when there is nothing to push', async () => {
    expect(await outbox.pushPending(signal)).toBe(false)

    docStore.readChangesSince.mockResolvedValueOnce({ changes: [], heads: ['head-1'] })
    await outbox.mark(ITEM)
    expect(await outbox.pushPending(signal)).toBe(false)

    expect(exchange).not.toHaveBeenCalled()
  })

  it('pushes changes encrypted with the item ID, then records the heads and clears the mark', async () => {
    await outbox.mark(ITEM)

    expect(await outbox.pushPending(signal)).toBe(true)

    expect(encryptBytes).toHaveBeenCalledWith(expect.any(Uint8Array), ITEM)
    expect(exchange).toHaveBeenCalledTimes(1)
    expect(itemSyncState.getServerHeads(ITEM)).toEqual(['head-2'])
    expect(await listPending()).toEqual([])
  })

  it('marks an acknowledged item dirty in the same save as its server heads', async () => {
    await outbox.mark(ITEM)
    const update = vi.spyOn(db, 'update')

    await outbox.pushPending(signal)

    expect(onAcknowledged).toHaveBeenCalledWith(ITEM)
    // The save, then the mark's clear
    const recordWrites = update.mock.calls.filter(([store]) => store === SYNC_LOG_STORES.items)
    expect(recordWrites).toHaveLength(2)
    expect(await db.get(SYNC_LOG_STORES.items, ITEM)).toEqual({ itemId: ITEM, serverHeads: ['head-2'], dirty: true })
  })

  it('marks nothing dirty for a false mark or a failed push', async () => {
    docStore.readChangesSince.mockResolvedValueOnce({ changes: [], heads: ['head-1'] })
    await outbox.mark(ITEM)
    await outbox.pushPending(signal)

    await outbox.mark(ITEM)
    exchange.mockRejectedValueOnce(new Error('offline'))
    await expect(outbox.pushPending(signal)).rejects.toThrow('offline')

    expect(onAcknowledged).not.toHaveBeenCalled()
  })

  describe('an acknowledgement that fails to save', () => {
    let failRecordSaves: boolean

    beforeEach(() => {
      // Set once the item is marked, so only the acknowledgement's save fails
      failRecordSaves = false
      const update = db.update.bind(db)
      vi.spyOn(db, 'update').mockImplementation((async (store: string, ...rest: unknown[]) => {
        if (store === SYNC_LOG_STORES.items && failRecordSaves) throw new Error('disk full')
        return (update as (...args: unknown[]) => Promise<void>)(store, ...rest)
      }) as typeof db.update)
    })

    it('keeps the mark and the item queued, and asks for the save again', async () => {
      const requestSave = vi.spyOn(itemSyncState, 'requestSave')
      await outbox.mark(ITEM)
      failRecordSaves = true

      await outbox.pushPending(signal)

      expect(await listPending()).toEqual([ITEM])
      expect(onAcknowledged).toHaveBeenCalledWith(ITEM)
      expect(itemSyncState.hasUnsaved(ITEM, 'serverHeads')).toBe(true)
      expect(itemSyncState.hasUnsaved(ITEM, 'dirty')).toBe(true)
      expect(requestSave).toHaveBeenCalled()
    })

    it('keeps the mark while the heads are unsaved, and clears it at the next push once they are saved', async () => {
      await outbox.mark(ITEM)
      failRecordSaves = true
      await outbox.pushPending(signal)
      // The doc has nothing after the heads the acknowledgement recorded
      docStore.readChangesSince.mockResolvedValue({ changes: [], heads: ['head-2'] })

      await outbox.pushPending(signal)
      expect(await listPending()).toEqual([ITEM])
      expect(exchange).toHaveBeenCalledTimes(1)

      failRecordSaves = false
      await itemSyncState.save()
      await outbox.pushPending(signal)

      expect(await listPending()).toEqual([])
      expect(await db.get(SYNC_LOG_STORES.items, ITEM)).toEqual({ itemId: ITEM, serverHeads: ['head-2'], dirty: true })
    })

    // Found by the sync model (seed 435864965, path 88:4:6:6:7). The debounced retry failed too, and
    // nothing saved the heads again, so the mark stayed for as long as the tab did.
    it('saves the heads again at the next push, once for every item waiting on them', async () => {
      const ITEM_2 = 'item-2' as ItemId
      await outbox.markAll([ITEM, ITEM_2])
      failRecordSaves = true
      await outbox.pushPending(signal)
      docStore.readChangesSince.mockImplementation(async (itemId: ItemId) => ({ changes: [], heads: [`${itemId}-head`] }))
      const save = vi.spyOn(itemSyncState, 'save')

      // Still failing: one try, and the marks stay
      await outbox.pushPending(signal)
      expect(save).toHaveBeenCalledTimes(1)
      expect(await listPending()).toEqual([ITEM, ITEM_2])

      failRecordSaves = false
      await outbox.pushPending(signal)

      expect(save).toHaveBeenCalledTimes(2)
      expect(await listPending()).toEqual([])
      expect(itemSyncState.hasUnsaved(ITEM, 'serverHeads')).toBe(false)
      expect(itemSyncState.hasUnsaved(ITEM_2, 'serverHeads')).toBe(false)
    })
  })

  describe('an acknowledgement whose doc fails to store', () => {
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      docStore.flushToStorage.mockRejectedValue(new DOMException('The disk is full', 'QuotaExceededError'))
    })

    it('stores the doc before saving the acknowledgement', async () => {
      docStore.flushToStorage.mockResolvedValue(undefined)
      const save = vi.spyOn(itemSyncState, 'save')
      await outbox.mark(ITEM)

      await outbox.pushPending(signal)

      expect(docStore.flushToStorage).toHaveBeenCalledWith([ITEM])
      expect(docStore.flushToStorage.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0])
      expect(await listPending()).toEqual([])
    })

    it('keeps the mark and the item queued, saving nothing first', async () => {
      const save = vi.spyOn(itemSyncState, 'save')
      await outbox.mark(ITEM)

      await outbox.pushPending(signal)

      expect(await listPending()).toEqual([ITEM])
      expect(onAcknowledged).toHaveBeenCalledWith(ITEM)
      expect(save).not.toHaveBeenCalled()
      expect(itemSyncState.hasUnsaved(ITEM, 'serverHeads')).toBe(true)
    })

    it('keeps the mark once the heads are saved, until the doc is stored', async () => {
      await outbox.mark(ITEM)
      await outbox.pushPending(signal)
      await itemSyncState.save()
      // The doc has nothing after the heads the acknowledgement recorded
      docStore.readChangesSince.mockResolvedValue({ changes: [], heads: ['head-2'] })

      await outbox.pushPending(signal)
      expect(await listPending()).toEqual([ITEM])
      expect(exchange).toHaveBeenCalledTimes(1)

      docStore.flushToStorage.mockResolvedValue(undefined)
      await outbox.pushPending(signal)
      expect(await listPending()).toEqual([])
    })
  })

  it('reads changes after the server heads', async () => {
    itemSyncState.setServerHeads(ITEM, ['head-1'])
    await outbox.mark(ITEM)

    await outbox.pushPending(signal)

    expect(docStore.readChangesSince).toHaveBeenCalledWith(ITEM, ['head-1'])
  })

  it('clears a false mark without a request', async () => {
    docStore.readChangesSince.mockResolvedValue({ changes: [], heads: ['head-1'] })
    await outbox.mark(ITEM)

    await outbox.pushPending(signal)

    expect(exchange).not.toHaveBeenCalled()
    expect(await listPending()).toEqual([])
  })

  it('keeps the mark of an edit made while a push was in flight', async () => {
    await outbox.mark(ITEM)
    exchange.mockImplementationOnce(async (push, onResults) => {
      await outbox.mark(ITEM)
      await acknowledge(push, onResults, signal)
    })

    await outbox.pushPending(signal)

    expect(await listPending()).toEqual([ITEM])
  })

  it('changes nothing locally when a push fails', async () => {
    await outbox.mark(ITEM)
    exchange.mockRejectedValueOnce(new Error('offline'))

    await expect(outbox.pushPending(signal)).rejects.toThrow('offline')

    expect(itemSyncState.hasServerHeads(ITEM)).toBe(false)
    expect(await listPending()).toEqual([ITEM])
  })

  it('groups changes in order into rows under the limit', async () => {
    const half = MAX_INCREMENTAL_MESSAGE_BYTES / 2
    docStore.readChangesSince.mockResolvedValue({
      changes: [bytes(half), bytes(half), bytes(half)],
      heads: ['head-2'],
    })
    await outbox.mark(ITEM)

    await outbox.pushPending(signal)

    expect(exchange.mock.calls[0][0]).toHaveLength(2)
    expect(encryptBytes.mock.calls.map(([row]) => row.byteLength)).toEqual([half * 2, half])
  })

  it('records nothing until every row of a split set is acknowledged, and a retry resends it all', async () => {
    const rowCount = Math.ceil(SYNC_BATCH_SIZES.logPushChars / MAX_INCREMENTAL_MESSAGE_BYTES) + 2
    const changes = Array.from({ length: rowCount }, () => bytes(MAX_INCREMENTAL_MESSAGE_BYTES))
    docStore.readChangesSince.mockResolvedValue({ changes, heads: ['head-2'] })
    await outbox.mark(ITEM)
    exchange.mockImplementationOnce(acknowledge).mockRejectedValueOnce(new Error('offline'))

    await expect(outbox.pushPending(signal)).rejects.toThrow('offline')

    expect(itemSyncState.hasServerHeads(ITEM)).toBe(false)
    expect(await listPending()).toEqual([ITEM])

    await outbox.pushPending(signal)

    expect(itemSyncState.getServerHeads(ITEM)).toEqual(['head-2'])
    expect(await listPending()).toEqual([])
    const sent = exchange.mock.calls.slice(2).flatMap(([push]) => push)
    expect(sent).toHaveLength(rowCount)
  })

  it('throws when the server leaves rows unacknowledged', async () => {
    await outbox.mark(ITEM)
    exchange.mockImplementationOnce(async (_push, onResults) => onResults([]))

    await expect(outbox.pushPending(signal)).rejects.toThrow("didn't acknowledge")

    expect(await listPending()).toEqual([ITEM])
  })

  describe('a change too large for a row', () => {
    const tooLarge = { changes: [bytes(10), bytes(MAX_INCREMENTAL_MESSAGE_BYTES + 1)], heads: ['head-2'], isDeleted: false }

    beforeEach(async () => {
      docStore.readChangesSince.mockResolvedValue(tooLarge)
      await outbox.mark(ITEM)
    })

    it('quarantines the item with its encrypted size, sending nothing and keeping the mark', async () => {
      await outbox.pushPending(signal)

      expect(quarantineOversized).toHaveBeenCalledExactlyOnceWith(ITEM, expect.any(Number))
      expect(quarantineOversized.mock.calls[0][1]).toBeGreaterThan(MAX_ITEM_SIZE_BYTES)
      expect(exchange).not.toHaveBeenCalled()
      expect(markSnapshotOnly).not.toHaveBeenCalled()
      expect(itemSyncState.isDirty(ITEM)).toBe(false)
      expect(await listPending()).toEqual([ITEM])
    })

    it('compresses it again only once the item has changed', async () => {
      const compress = vi.spyOn(compressChangeModule, 'compressChange')
      await outbox.pushPending(signal)
      await outbox.pushPending(signal)
      expect(compress).toHaveBeenCalledTimes(2)
      // Asked for each time, in case the quarantine couldn't be stored or the user retried the item
      expect(quarantineOversized).toHaveBeenCalledTimes(2)

      docStore.readChangesSince.mockResolvedValue({ ...tooLarge, heads: ['head-3'] })
      await outbox.pushPending(signal)
      expect(compress).toHaveBeenCalledTimes(4)
    })

    it('still pushes the other items', async () => {
      const other = 'item-2' as ItemId
      docStore.readChangesSince.mockImplementation(async (itemId: ItemId) => (
        itemId === ITEM ? tooLarge : { changes: [bytes(10)], heads: ['head-2'], isDeleted: false }
      ))
      await outbox.mark(other)

      await outbox.pushPending(signal)

      expect(itemSyncState.getServerHeads(other)).toEqual(['head-2'])
      expect(await listPending()).toEqual([ITEM])
    })

    // Recreating it would copy an item that may lack what the server's snapshot holds
    it('quarantines nothing while the item waits for the server\'s snapshot', async () => {
      await itemSyncState.awaitSnapshots([ITEM])

      await outbox.pushPending(signal)

      expect(quarantineOversized).not.toHaveBeenCalled()
      expect(await listPending()).toEqual([ITEM])
    })

    it('leaves a deleted item\'s delete to its tombstone, clearing the mark', async () => {
      docStore.readChangesSince.mockResolvedValue({ ...tooLarge, isDeleted: true })

      await outbox.pushPending(signal)

      expect(quarantineOversized).not.toHaveBeenCalled()
      expect(exchange).not.toHaveBeenCalled()
      expect(await db.get(SYNC_LOG_STORES.items, ITEM)).toEqual({ itemId: ITEM, serverHeads: ['head-2'], dirty: true })
      expect(await listPending()).toEqual([])
    })
  })

  it('still leaves an item to its snapshot after a reload once the server has refused it', async () => {
    await outbox.mark(ITEM)
    itemSyncState.setSnapshotOnly(ITEM)
    await itemSyncState.shutdown()

    itemSyncState = new ItemSyncState({ db, session })
    await itemSyncState.load()
    const reloaded = new ChangeOutbox({
      docStore: docStore as unknown as ChangeOutboxDeps['docStore'],
      keys: { encryptBytes } as unknown as KeyProvider,
      session,
      itemSyncState,
      exchange,
      snapshotSchedule: { markSnapshotOnly },
      oversizedItems: { quarantine: quarantineOversized },
      onMarked,
      onAcknowledged,
    })
    docStore.readChangesSince.mockClear()
    await reloaded.pushPending(signal)

    expect(itemSyncState.isSnapshotOnly(ITEM)).toBe(true)
    expect(docStore.readChangesSince).not.toHaveBeenCalled()
    expect(exchange).not.toHaveBeenCalled()
  })

  describe('filling requests', () => {
    const items = (count: number): ItemId[] => Array.from({ length: count }, (_, index) => `item-${index}` as ItemId)

    it('sends many small items in one request', async () => {
      const itemIds = items(40)
      await outbox.markAll(itemIds)

      await outbox.pushPending(signal)

      expect(exchange).toHaveBeenCalledTimes(1)
      expect(exchange.mock.calls[0][0]).toHaveLength(40)
      expect(await listPending()).toEqual([])
    })

    it('starts a new request at the row limit, never splitting an item across two', async () => {
      docStore.readChangesSince.mockResolvedValue({
        changes: [bytes(MAX_INCREMENTAL_MESSAGE_BYTES), bytes(MAX_INCREMENTAL_MESSAGE_BYTES)],
        heads: ['head-2'],
      })
      const itemIds = items(60)

      await outbox.pushItems(itemIds, signal)

      const sizes = exchange.mock.calls.map(([push]) => push.length)
      expect(sizes.every(size => size <= SYNC_BATCH_SIZES.logPushRows && size % 2 === 0)).toBe(true)
      expect(sizes.reduce((total, size) => total + size, 0)).toBe(120)
      expect(itemIds.every(itemId => itemSyncState.getServerHeads(itemId)?.[0] === 'head-2')).toBe(true)
    })

    it('starts a new request before the ciphertext limit', async () => {
      const rowsPerItem = 3
      docStore.readChangesSince.mockResolvedValue({
        changes: Array.from({ length: rowsPerItem }, () => bytes(MAX_INCREMENTAL_MESSAGE_BYTES)),
        heads: ['head-2'],
      })
      const itemIds = items(Math.ceil(SYNC_BATCH_SIZES.logPushChars / (MAX_INCREMENTAL_MESSAGE_BYTES * rowsPerItem)) + 1)

      await outbox.pushItems(itemIds, signal)

      expect(exchange.mock.calls.length).toBeGreaterThan(1)
      for (const [push] of exchange.mock.calls) {
        const chars = push.reduce((total, message) => total + message.encryptedMessage.cipher.length, 0)
        expect(chars).toBeLessThanOrEqual(SYNC_BATCH_SIZES.logPushChars)
      }
    })

    it('stops between requests when aborted', async () => {
      docStore.readChangesSince.mockResolvedValue({
        changes: [bytes(MAX_INCREMENTAL_MESSAGE_BYTES), bytes(MAX_INCREMENTAL_MESSAGE_BYTES)],
        heads: ['head-2'],
      })
      const controller = new AbortController()
      exchange.mockImplementation(async (push, onResults) => {
        await acknowledge(push, onResults, signal)
        controller.abort()
      })

      await expect(outbox.pushItems(items(8), controller.signal)).rejects.toThrow()

      expect(exchange).toHaveBeenCalledTimes(1)
      expect(exchange.mock.calls[0][0].length).toBeLessThan(16)
    })
  })

  describe('a request the server refuses', () => {
    const OTHER = 'item-2' as ItemId
    const refused = Object.assign(new Error('Invalid input'), { data: { code: 'BAD_REQUEST', httpStatus: 400 } })

    /** The server refuses any request carrying ITEM's rows, and acknowledges the rest */
    const refuseItem: LogExchange = async (push, onResults) => {
      if (push.some(message => message.itemId === ITEM)) throw refused
      await acknowledge(push, onResults, signal)
    }

    it('delivers the item it refuses on its own by snapshot, and pushes the others', async () => {
      exchange.mockImplementation(refuseItem)
      await outbox.mark(ITEM)
      await outbox.mark(OTHER)

      // OTHER's request read the log
      expect(await outbox.pushPending(signal)).toBe(true)

      expect(itemSyncState.isSnapshotOnly(ITEM)).toBe(true)
      expect(markSnapshotOnly).toHaveBeenCalledWith(ITEM)
      expect(itemSyncState.getServerHeads(OTHER)).toEqual(['head-2'])
      // The snapshot carries ITEM's changes, so its mark stays until that's confirmed
      expect(await listPending()).toEqual([ITEM])

      exchange.mockClear()
      await outbox.pushPending(signal)
      expect(exchange).not.toHaveBeenCalled()
    })

    // The poll reads the log itself
    it('reports no read when the server refused every request', async () => {
      exchange.mockImplementation(refuseItem)
      await outbox.mark(ITEM)

      expect(await outbox.pushPending(signal)).toBe(false)
      expect(exchange).toHaveBeenCalledTimes(1)
    })

    it('finds the refused item among a full request by halving it', async () => {
      exchange.mockImplementation(refuseItem)
      const others = Array.from({ length: 31 }, (_, index) => `other-${index}` as ItemId)
      await outbox.markAll([...others, ITEM])

      await outbox.pushPending(signal)

      expect(itemSyncState.isSnapshotOnly(ITEM)).toBe(true)
      expect(others.every(itemId => itemSyncState.getServerHeads(itemId)?.[0] === 'head-2')).toBe(true)
      expect(await listPending()).toEqual([ITEM])
      // 32 items take a refused request per halving down to ITEM, and one accepted request per other half
      expect(exchange.mock.calls.length).toBeLessThanOrEqual(1 + 2 * Math.log2(32))
    })

    it('still fails the push on an outage, which a later poll retries', async () => {
      exchange.mockRejectedValue(Object.assign(new Error('Service unavailable'), { data: { httpStatus: 503 } }))
      await outbox.mark(ITEM)

      await expect(outbox.pushPending(signal)).rejects.toThrow('Service unavailable')

      expect(itemSyncState.isSnapshotOnly(ITEM)).toBe(false)
      expect(markSnapshotOnly).not.toHaveBeenCalled()
    })

    // The account is over its log quota: nothing is wrong with the item, so it mustn't go snapshot-only,
    // and the poll still has to read the log, so the push defers rather than failing it
    it('defers outbound writes when the account is over its log quota, keeping the marks, until the delay ends or is lifted', async () => {
      exchange.mockRejectedValue(Object.assign(new Error('QUOTA_EXCEEDED'), {
        data: { code: 'TOO_MANY_REQUESTS', httpStatus: 429 },
      }))
      await outbox.mark(ITEM)

      expect(await outbox.pushPending(signal)).toBe(false)
      expect(session.outboundQuota.isDeferred(now)).toBe(true)
      expect(itemSyncState.isSnapshotOnly(ITEM)).toBe(false)
      expect(markSnapshotOnly).not.toHaveBeenCalled()
      expect(await listPending()).toEqual([ITEM])

      // Neither the poll's push nor a snapshot build's sends anything meanwhile
      exchange.mockClear()
      expect(await outbox.pushPending(signal)).toBe(false)
      expect(await outbox.pushItems([ITEM], signal)).toBe(false)
      expect(exchange).not.toHaveBeenCalled()

      now += SYNC_TIMEOUTS.outboundQuotaRetry
      expect(session.outboundQuota.isDeferred(now)).toBe(false)
      await outbox.pushPending(signal)
      expect(exchange).toHaveBeenCalledTimes(1)
      expect(session.outboundQuota.isDeferred(now)).toBe(true)

      session.outboundQuota.lift()
      expect(session.outboundQuota.isDeferred(now)).toBe(false)
    })

    // One deferral for every outbound write: a snapshot upload refused for the storage quota holds pushes too
    it('pushes nothing while a refused snapshot upload has deferred outbound writes', async () => {
      await outbox.mark(ITEM)
      session.outboundQuota.defer(now)

      expect(await outbox.pushPending(signal)).toBe(false)
      expect(await outbox.pushItems([ITEM], signal)).toBe(false)
      expect(exchange).not.toHaveBeenCalled()
      expect(await listPending()).toEqual([ITEM])
    })

    it('still fails the push when the server refuses the session', async () => {
      exchange.mockRejectedValue(Object.assign(new Error('UNAUTHORIZED'), { data: { code: 'UNAUTHORIZED', httpStatus: 401 } }))
      await outbox.mark(ITEM)

      await expect(outbox.pushPending(signal)).rejects.toThrow('UNAUTHORIZED')
      expect(itemSyncState.isSnapshotOnly(ITEM)).toBe(false)
    })
  })

  it('keeps the mark of a doc that exists but will not load, and clears one with no doc', async () => {
    docStore.readChangesSince.mockResolvedValue(null)
    await outbox.mark(ITEM)

    await outbox.pushPending(signal)
    expect(await listPending()).toEqual([ITEM])

    docStore.hasDataInStorage.mockResolvedValue(false)
    await outbox.pushPending(signal)
    expect(await listPending()).toEqual([])
  })

  it('pushes the given items whether or not they are marked', async () => {
    await outbox.pushItems([ITEM], signal)

    expect(exchange).toHaveBeenCalledTimes(1)
    expect(itemSyncState.getServerHeads(ITEM)).toEqual(['head-2'])
  })
})
