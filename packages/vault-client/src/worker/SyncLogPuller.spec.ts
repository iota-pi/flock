import type { Mock } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import type { ItemId, SyncLogEntry } from '@vault/shared'
import type { KeyProvider } from '../keys/Keyring'
import type { ManifestAsk, ManifestAskOptions } from './ManifestSyncManager'
import { SyncLogPuller, type LogPage, type SyncLogPullerDeps } from './SyncLogPuller'
import { IncomingChanges, type IncomingChangesDeps } from './IncomingChanges'
import { ItemSyncState } from './ItemSyncState'
import { SyncSessionState } from './SyncSessionState'
import { SyncLogDatabase } from './stores/SyncLogDatabase'
import type { ItemSyncRecord } from './stores/itemSyncRecords'
import { SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { MissingKeyError } from './utils/decryptWithKeyResolution'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

type AnyMock = Mock<(...args: any[]) => any>

const ITEM = 'item-1' as ItemId
const NOW = 1_000_000

function entry(seq: number, overrides: Partial<SyncLogEntry> = {}): SyncLogEntry {
  return {
    seq,
    itemId: ITEM,
    encryptedMessage: { iv: 'iv', cipher: `row-${seq}`, kver: '1' },
    createdAt: NOW,
    ...overrides,
  }
}

function page(entries: SyncLogEntry[], overrides: Partial<LogPage> = {}): LogPage {
  return { entries, hasMore: false, serverNow: NOW, ...overrides }
}

const FETCHED = { added: [], success: true, fetchedManifest: true }

/** Holds asks as `ManifestSyncManager` does, and meets them all when a sync fetches the manifest */
class FakeManifest {
  private readonly asks = new Set<ManifestAskOptions>()

  readonly ask = (options: ManifestAskOptions): ManifestAsk => {
    const { asks } = this
    asks.add(options)
    return {
      get isOpen() { return asks.has(options) },
      close: () => {
        asks.delete(options)
        return { added: [], success: false, fetchedManifest: false }
      },
    }
  }

  /** The asks waiting */
  get open(): ManifestAskOptions[] {
    return Array.from(this.asks)
  }

  fetch(): void {
    for (const options of this.open) {
      this.asks.delete(options)
      options.onMet?.(FETCHED)
    }
  }
}

const RECOVERY = { mode: 'now' }
const CATCH_UP = expect.objectContaining({ mode: 'now', beforeRead: true })

describe('SyncLogPuller', () => {
  let session: SyncSessionState
  let stored: { cursor: number; lastPullAt: number | null }
  let cursorStore: { load: AnyMock; save: AnyMock }
  let keys: { hasKey: AnyMock; decryptBytes: AnyMock; waitForKey: AnyMock }
  let incoming: { apply: AnyMock; indexApplied: AnyMock }
  let reconciler: { park: AnyMock; onLogEntry: AnyMock }
  let itemSyncState: { save: AnyMock }
  let onRemoteChangesApplied: AnyMock
  let manifest: FakeManifest
  let puller: SyncLogPuller

  beforeEach(async () => {
    session = new SyncSessionState()
    stored = { cursor: 0, lastPullAt: NOW - 1000 }
    cursorStore = {
      load: vi.fn(async () => stored),
      save: vi.fn(async (position: typeof stored) => {
        stored = { ...position }
      }),
    }
    keys = {
      hasKey: vi.fn().mockReturnValue(true),
      decryptBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
      waitForKey: vi.fn().mockResolvedValue(false),
    }
    incoming = {
      apply: vi.fn().mockResolvedValue(true),
      indexApplied: vi.fn().mockResolvedValue(undefined),
    }
    reconciler = { park: vi.fn().mockResolvedValue(undefined), onLogEntry: vi.fn() }
    itemSyncState = { save: vi.fn().mockResolvedValue(undefined) }
    onRemoteChangesApplied = vi.fn()
    manifest = new FakeManifest()
    puller = new SyncLogPuller({
      cursorStore: cursorStore as unknown as SyncLogPullerDeps['cursorStore'],
      keys: keys as unknown as KeyProvider,
      session,
      incoming: incoming as unknown as SyncLogPullerDeps['incoming'],
      reconciler: reconciler as unknown as SyncLogPullerDeps['reconciler'],
      askManifest: manifest.ask,
      itemSyncState: itemSyncState as unknown as SyncLogPullerDeps['itemSyncState'],
      onRemoteChangesApplied,
    })
    await puller.loadState()
  })

  afterEach(async () => {
    await puller.shutdown({ clearLocalData: true })
  })

  it('applies entries in seq order, decrypted with their item ID, and advances the cursor', async () => {
    await puller.process(page([entry(2), entry(1)]))

    expect(keys.decryptBytes.mock.calls.map(([payload]) => payload.cipher)).toEqual(['row-1', 'row-2'])
    expect(keys.decryptBytes).toHaveBeenCalledWith(expect.anything(), ITEM, undefined)
    expect(puller.cursor).toBe(2)
    expect(onRemoteChangesApplied).toHaveBeenCalledExactlyOnceWith([ITEM])
  })

  it('reports only the items whose rows applied', async () => {
    const OTHER = 'item-2' as ItemId
    incoming.apply.mockImplementation(async (itemId: ItemId) => itemId === ITEM)

    await puller.process(page([entry(1), entry(2, { itemId: OTHER })]))

    expect(onRemoteChangesApplied).toHaveBeenCalledExactlyOnceWith([ITEM])
  })

  it('fails the page when reporting its items fails, and reports them again with the next page', async () => {
    onRemoteChangesApplied.mockRejectedValueOnce(new Error('store failed'))

    await expect(puller.process(page([entry(1)]))).rejects.toThrow('store failed')
    expect(incoming.indexApplied).toHaveBeenCalledTimes(1)
    expect(puller.cursor).toBe(1)

    await puller.process(page([]))
    expect(onRemoteChangesApplied.mock.calls).toEqual([[[ITEM]], [[ITEM]]])

    await puller.process(page([]))
    expect(onRemoteChangesApplied).toHaveBeenCalledTimes(2)
  })

  it('skips entries it has already processed', async () => {
    await puller.process(page([entry(1)]))
    incoming.apply.mockClear()

    await puller.process(page([entry(1), entry(2)]))

    expect(incoming.apply).toHaveBeenCalledTimes(1)
  })

  it('only advances the cursor for a row this device pushed, which counts as its own', async () => {
    puller.recordOwnPushes([{ itemId: ITEM, seq: 1 }])

    await puller.process(page([entry(1)]))

    expect(puller.cursor).toBe(1)
    expect(keys.decryptBytes).not.toHaveBeenCalled()
    expect(onRemoteChangesApplied).not.toHaveBeenCalled()
  })

  it('recognises its own row on a later page than the poll that pushed it', async () => {
    puller.recordOwnPushes([{ itemId: ITEM, seq: 2 }])

    await puller.process(page([entry(1)], { hasMore: true }))
    keys.decryptBytes.mockClear()
    await puller.process(page([entry(2)]))

    expect(puller.cursor).toBe(2)
    expect(keys.decryptBytes).not.toHaveBeenCalled()
  })

  it('parks an entry with a missing key and moves on', async () => {
    keys.hasKey.mockReturnValue(false)
    const onlyKeyTwoMissing = entry(1, { encryptedMessage: { iv: 'iv', cipher: 'row-1', kver: '2' } })

    await puller.process(page([onlyKeyTwoMissing]))

    expect(reconciler.park).toHaveBeenCalledWith(onlyKeyTwoMissing, 'missingKey')
    expect(puller.cursor).toBe(1)
    expect(new MissingKeyError('2').kver).toBe('2')
  })

  it('parks an entry that fails to decrypt and moves on', async () => {
    keys.decryptBytes.mockRejectedValueOnce(new Error('bad tag'))

    await puller.process(page([entry(1), entry(2)]))

    expect(reconciler.park).toHaveBeenCalledWith(entry(1), 'decryption')
    expect(incoming.apply).toHaveBeenCalledTimes(1)
    expect(puller.cursor).toBe(2)
  })

  it('parks an entry with missing dependencies', async () => {
    incoming.apply.mockResolvedValueOnce(false)

    await puller.process(page([entry(1)]))

    expect(reconciler.park).toHaveBeenCalledWith(entry(1), 'missingDeps')
    expect(puller.cursor).toBe(1)
    expect(onRemoteChangesApplied).not.toHaveBeenCalled()
  })

  it('parks an entry that fails to apply, such as for an unreadable doc', async () => {
    incoming.apply.mockRejectedValueOnce(new Error('refusing to overwrite'))

    await puller.process(page([entry(1)]))

    expect(reconciler.park).toHaveBeenCalledWith(entry(1), 'apply')
    expect(puller.cursor).toBe(1)
  })

  it('holds the cursor before a page in which parking failed, so the poll fails and its rows are read again', async () => {
    incoming.apply.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    reconciler.park.mockRejectedValueOnce(new Error('quota'))

    await expect(puller.process(page([entry(1), entry(2)]))).rejects.toThrow('quota')

    expect(puller.cursor).toBe(0)
    expect(incoming.indexApplied).not.toHaveBeenCalled()

    await puller.process(page([entry(1), entry(2)]))
    expect(incoming.apply).toHaveBeenCalledTimes(4)
    expect(puller.cursor).toBe(2)
  })

  it('tells the reconciler about each entry applied for an item', async () => {
    await puller.process(page([entry(1)]))

    expect(reconciler.onLogEntry).toHaveBeenCalledWith(ITEM)
  })

  it('indexes the items a page applied once the page is done', async () => {
    await puller.process(page([entry(1), entry(2)]))

    expect(incoming.indexApplied).toHaveBeenCalledTimes(1)
    expect(incoming.indexApplied.mock.invocationCallOrder[0])
      .toBeGreaterThan(Math.max(...incoming.apply.mock.invocationCallOrder))
  })

  describe('when a page fails to store', () => {
    beforeEach(() => {
      incoming.indexApplied.mockRejectedValueOnce(new Error('disk full'))
    })

    it('fails the page and stays before it, then reads all of it again', async () => {
      const rows = page([entry(1), entry(2)])
      await expect(puller.process(rows)).rejects.toThrow('disk full')

      expect(puller.cursor).toBe(0)
      expect(onRemoteChangesApplied).not.toHaveBeenCalled()
      await puller.shutdown()
      expect(stored).toEqual({ cursor: 0, lastPullAt: NOW - 1000 })

      await puller.process(rows)
      expect(incoming.apply).toHaveBeenCalledTimes(4)
      expect(puller.cursor).toBe(2)
    })

    it('never polls again at once, whether or not the log has more rows', async () => {
      await expect(puller.process(page([entry(1)], { hasMore: true }))).rejects.toThrow('disk full')

      expect(puller.hasImmediatePendingPulls()).toBe(false)
    })

    it('still knows its own rows when it reads them again', async () => {
      puller.recordOwnPushes([{ itemId: ITEM, seq: 1 }])
      await expect(puller.process(page([entry(1)]))).rejects.toThrow('disk full')

      await puller.process(page([entry(1)]))

      expect(puller.cursor).toBe(1)
      expect(incoming.indexApplied).toHaveBeenLastCalledWith(new Set([ITEM]))
      expect(incoming.apply).not.toHaveBeenCalled()
      expect(onRemoteChangesApplied).not.toHaveBeenCalled()
    })

    it('passes a lost row again, asking for one recovery sync', async () => {
      const afterGap = page([entry(3)])
      await expect(puller.process(afterGap)).rejects.toThrow('disk full')
      expect(puller.cursor).toBe(0)

      await puller.process(afterGap)

      expect(puller.cursor).toBe(3)
      expect(manifest.open).toEqual([RECOVERY])
    })

    it('goes on catching up', async () => {
      await puller.rewind()
      puller.askCatchUpIfBehind(NOW)
      manifest.fetch()
      await expect(puller.process(page([entry(1)]))).rejects.toThrow('disk full')
      await puller.shutdown()
      expect(stored).toEqual({ cursor: 0, lastPullAt: null })

      // Expected while catching up, so it asks for no recovery
      await puller.process(page([entry(3)]))
      expect(manifest.open).toEqual([])
      expect(puller.isCaughtUp).toBe(true)
    })
  })

  it('leaves a page for the next session if this one shuts down while applying it', async () => {
    incoming.apply.mockImplementationOnce(async () => {
      session.markShutdown()
      return true
    })

    await puller.process(page([entry(1)]))
    await puller.shutdown()

    expect(incoming.indexApplied).not.toHaveBeenCalled()
    expect(stored.cursor).toBe(0)
  })

  describe('gaps', () => {
    it('moves past a gap, logs it and asks for a manifest sync', async () => {
      await puller.process(page([entry(3)]))

      expect(puller.cursor).toBe(3)
      expect(manifest.open).toEqual([RECOVERY])
      expect(manifest.open[0].beforeRead).toBeFalsy()
    })

    it('keeps asking for the recovery sync until one fetches the manifest', async () => {
      await puller.process(page([entry(3)]))
      await puller.process(page([entry(4)]))

      expect(manifest.open).toEqual([RECOVERY])
      expect(puller.isRecoveryAsked).toBe(true)

      manifest.fetch()
      expect(puller.isRecoveryAsked).toBe(false)
    })

    it('expects gaps while catching up, and asks for no second manifest sync', async () => {
      stored = { cursor: 0, lastPullAt: null }
      const fresh = new SyncLogPuller({
        cursorStore: cursorStore as unknown as SyncLogPullerDeps['cursorStore'],
        keys: keys as unknown as KeyProvider,
        session,
        incoming: incoming as unknown as SyncLogPullerDeps['incoming'],
        reconciler: reconciler as unknown as SyncLogPullerDeps['reconciler'],
        askManifest: manifest.ask,
        itemSyncState: itemSyncState as unknown as SyncLogPullerDeps['itemSyncState'],
      })
      await fresh.loadState()
      expect(fresh.askCatchUpIfBehind(NOW)).toBe(true)
      manifest.fetch()

      await fresh.process(page([entry(5)]))

      expect(fresh.cursor).toBe(5)
      expect(manifest.open).toEqual([])
      await fresh.shutdown({ clearLocalData: true })
    })
  })

  describe('catch-up', () => {
    it('needs a manifest sync with no record of a finished pull', async () => {
      stored = { cursor: 3, lastPullAt: null }
      const fresh = new SyncLogPuller({
        cursorStore: cursorStore as unknown as SyncLogPullerDeps['cursorStore'],
        keys: keys as unknown as KeyProvider,
        session,
        incoming: incoming as unknown as SyncLogPullerDeps['incoming'],
        reconciler: reconciler as unknown as SyncLogPullerDeps['reconciler'],
        askManifest: manifest.ask,
        itemSyncState: itemSyncState as unknown as SyncLogPullerDeps['itemSyncState'],
      })
      await fresh.loadState()

      expect(fresh.needsCatchUpManifest(NOW)).toBe(true)
      expect(fresh.isCaughtUp).toBe(false)

      expect(fresh.askCatchUpIfBehind(NOW)).toBe(true)
      expect(fresh.askCatchUpIfBehind(NOW)).toBe(true)
      expect(manifest.open).toEqual([CATCH_UP])

      const caughtUp = fresh.whenCaughtUp()
      manifest.fetch()
      await caughtUp
      expect(fresh.needsCatchUpManifest(NOW)).toBe(false)
      expect(fresh.askCatchUpIfBehind(NOW)).toBe(false)
      await fresh.shutdown({ clearLocalData: true })
    })

    it('drops a page when the server clock shows it is behind, and reads again at once after catching up', async () => {
      const behind = page([entry(1)], { serverNow: NOW - 1000 + SYNC_TIMEOUTS.logCatchUpAge + 1 })

      expect(puller.dropPageIfBehind(behind)).toBe(true)
      expect(puller.hasImmediatePendingPulls()).toBe(true)
      expect(puller.isCatchUpAsked).toBe(true)
      // Asked for, so it's due whatever the local clock says
      expect(puller.needsCatchUpManifest(NOW)).toBe(true)

      manifest.fetch()
      expect(puller.dropPageIfBehind(behind)).toBe(false)
    })

    it('stays caught up until the end of the log, then goes by the last finished pull', async () => {
      stored = { cursor: 0, lastPullAt: null }
      await puller.shutdown({ clearLocalData: true })
      const fresh = new SyncLogPuller({
        cursorStore: cursorStore as unknown as SyncLogPullerDeps['cursorStore'],
        keys: keys as unknown as KeyProvider,
        session,
        incoming: incoming as unknown as SyncLogPullerDeps['incoming'],
        reconciler: reconciler as unknown as SyncLogPullerDeps['reconciler'],
        askManifest: manifest.ask,
        itemSyncState: itemSyncState as unknown as SyncLogPullerDeps['itemSyncState'],
      })
      puller = fresh
      await fresh.loadState()
      fresh.askCatchUpIfBehind(NOW)
      manifest.fetch()

      await fresh.process(page([entry(1)], { hasMore: true }))
      expect(fresh.needsCatchUpManifest(NOW + SYNC_TIMEOUTS.logCatchUpAge * 2)).toBe(false)

      await fresh.process(page([entry(2)]))
      expect(fresh.needsCatchUpManifest(NOW)).toBe(false)
      expect(fresh.needsCatchUpManifest(NOW + SYNC_TIMEOUTS.logCatchUpAge + 1)).toBe(true)
    })

    it('goes by the server clock from the last page, however far off the device clock is', async () => {
      // NOW is decades before this device's clock
      await puller.process(page([]))

      expect(puller.serverNow).toBeCloseTo(NOW, -3)
      expect(puller.isCaughtUp).toBe(true)
      expect(puller.askCatchUpIfBehind()).toBe(false)
      expect(manifest.open).toEqual([])
    })

    it('needs one when the last finished pull is older than the catch-up age', () => {
      expect(puller.needsCatchUpManifest(NOW)).toBe(false)
      expect(puller.needsCatchUpManifest(NOW - 1000 + SYNC_TIMEOUTS.logCatchUpAge + 1)).toBe(true)
    })

    it('records a finished pull only when the log has no more rows', async () => {
      await puller.process(page([entry(1)], { hasMore: true, serverNow: NOW + 5000 }))
      await puller.shutdown()
      expect(stored.lastPullAt).toBe(NOW - 1000)

      await puller.process(page([entry(2)], { serverNow: NOW + 6000 }))
      await puller.shutdown()
      expect(stored).toEqual({ cursor: 2, lastPullAt: NOW + 6000 })
    })
  })

  // The server ended the page before a missing row that may only not be visible yet
  describe('truncated pages', () => {
    const truncated = (entries: SyncLogEntry[], overrides: Partial<LogPage> = {}) => page(entries, { truncated: true, ...overrides })

    it('applies the rows before the gap, without counting as a finished pull or polling again at once', async () => {
      await puller.process(page([entry(1)], { hasMore: true }))

      await puller.process(truncated([entry(2)], { serverNow: NOW + 5000 }))

      expect(puller.cursor).toBe(2)
      expect(puller.hasImmediatePendingPulls()).toBe(false)
      expect(manifest.open).toEqual([])
      await puller.shutdown()
      expect(stored).toEqual({ cursor: 2, lastPullAt: NOW - 1000 })

      await puller.process(page([entry(3), entry(4)], { serverNow: NOW + 6000 }))
      expect(keys.decryptBytes).toHaveBeenCalledTimes(4)
      await puller.shutdown()
      expect(stored).toEqual({ cursor: 4, lastPullAt: NOW + 6000 })
    })

    it('never polls again at once, even if the server says there are more rows (rule 4)', async () => {
      await puller.process(truncated([entry(1)], { hasMore: true }))

      expect(puller.hasImmediatePendingPulls()).toBe(false)
    })

    it('still knows its own rows behind the gap after an empty page', async () => {
      puller.recordOwnPushes([{ itemId: ITEM, seq: 2 }])

      await puller.process(truncated([]))
      expect(puller.cursor).toBe(0)
      expect(puller.hasImmediatePendingPulls()).toBe(false)

      await puller.process(page([entry(1), entry(2)]))

      expect(keys.decryptBytes.mock.calls.map(([payload]) => payload.cipher)).toEqual(['row-1'])
      expect(incoming.indexApplied).toHaveBeenLastCalledWith(new Set([ITEM]))
      expect(puller.cursor).toBe(2)
    })

    it('passes an earlier gap whose rows were lost', async () => {
      await puller.process(truncated([entry(3)]))

      expect(puller.cursor).toBe(3)
      expect(manifest.open).toEqual([RECOVERY])
    })

    it('goes on catching up, so that rows that expired before a fresh one never count as lost', async () => {
      await puller.rewind()
      puller.askCatchUpIfBehind(NOW)
      manifest.fetch()

      // Rows 1 to 4 have expired, and row 5 was just written
      await puller.process(truncated([]))
      expect(puller.isCaughtUp).toBe(true)
      expect(puller.needsCatchUpManifest(NOW + SYNC_TIMEOUTS.logCatchUpAge * 2)).toBe(false)
      await puller.shutdown()
      expect(stored).toEqual({ cursor: 0, lastPullAt: null })

      await puller.process(page([entry(5)]))
      expect(puller.cursor).toBe(5)
      expect(manifest.open).toEqual([])

      // It has finished catching up now, so the next gap is an error again
      await puller.process(page([entry(7)]))
      expect(manifest.open).toEqual([RECOVERY])
    })

    it('reads from the start after a rewind, applying its own rows once they are visible', async () => {
      puller.recordOwnPushes([{ itemId: ITEM, seq: 2 }])
      await puller.process(truncated([]))
      await puller.rewind()
      puller.askCatchUpIfBehind(NOW)
      manifest.fetch()

      await puller.process(truncated([entry(1)]))
      await puller.process(page([entry(2)]))

      expect(incoming.apply).toHaveBeenCalledTimes(2)
      expect(puller.cursor).toBe(2)
    })
  })

  it('polls again at once only for more rows', async () => {
    await puller.process(page([entry(1)], { hasMore: true }))
    expect(puller.hasImmediatePendingPulls()).toBe(true)

    await puller.process(page([entry(2)]))
    expect(puller.hasImmediatePendingPulls()).toBe(false)
  })


  describe('saving the cursor', () => {
    it('stores the docs of pulled rows and its own before moving past them', async () => {
      const cursors: number[] = []
      incoming.indexApplied.mockImplementation(async () => { cursors.push(puller.cursor) })
      const other = 'item-2' as ItemId
      puller.recordOwnPushes([{ itemId: other, seq: 3 }])

      await puller.process(page([entry(1), entry(2), entry(3, { itemId: other })]))
      await puller.shutdown()

      expect(cursors).toEqual([0])
      expect(incoming.indexApplied).toHaveBeenCalledExactlyOnceWith(new Set([other]))
      expect(stored.cursor).toBe(3)
    })

    it('stores the S2 records for pulled changes before saving the cursor', async () => {
      const order: string[] = []
      itemSyncState.save.mockImplementation(async () => {
        order.push('records')
      })
      cursorStore.save.mockImplementation(async (position: typeof stored) => {
        order.push(`save:${position.cursor}`)
        stored = { ...position }
      })

      await puller.process(page([entry(1)]))
      await puller.shutdown()

      expect(order).toEqual(['records', 'save:1'])
    })

    it("doesn't save the cursor if the S2 records fail to store, and stores it again next time", async () => {
      itemSyncState.save.mockRejectedValueOnce(new Error('QuotaExceededError'))
      await puller.process(page([entry(1)]))
      await puller.shutdown()

      expect(cursorStore.save).not.toHaveBeenCalled()
      expect(stored.cursor).toBe(0)

      await puller.process(page([entry(2)]))
      await puller.shutdown()

      expect(stored.cursor).toBe(2)
    })

    // C1: a debounced save can run while a page is still being applied, and S2 must cover every row
    // under the cursor it stores
    describe('with the real records', () => {
      let db: SyncLogDatabase
      let state: ItemSyncState
      let realPuller: SyncLogPuller

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        vi.stubGlobal('indexedDB', new IDBFactory())
        db = new SyncLogDatabase('account-1')
        state = new ItemSyncState({ db, session })
        const docStore = {
          applyIncomingChanges: vi.fn(async () => ({ status: 'applied', addedChanges: true })),
          flushToStorage: vi.fn().mockResolvedValue(undefined),
          getAutomergeItem: vi.fn(async (itemId: ItemId) => ({ id: itemId })),
        }
        const realIncoming = new IncomingChanges({
          docStore: docStore as unknown as IncomingChangesDeps['docStore'],
          indexManager: { addItemIds: vi.fn().mockResolvedValue(undefined), removeItemIds: vi.fn().mockResolvedValue(undefined) },
          itemSyncState: state,
          onItemApplied: vi.fn(),
        })
        realPuller = new SyncLogPuller({
          cursorStore: cursorStore as unknown as SyncLogPullerDeps['cursorStore'],
          keys: keys as unknown as KeyProvider,
          session,
          incoming: realIncoming,
          reconciler: reconciler as unknown as SyncLogPullerDeps['reconciler'],
          askManifest: manifest.ask,
          itemSyncState: state,
        })
      })

      afterEach(async () => {
        await realPuller.shutdown({ clearLocalData: true })
        await state.shutdown({ clearLocalData: true })
        await db.close()
        vi.useRealTimers()
      })

      it('stays before a page still being applied, with pulledAt saved for every item under its cursor', async () => {
        const [A, B, C] = ['item-a', 'item-b', 'item-c'] as ItemId[]
        const stalled = Promise.withResolvers<Uint8Array>()
        keys.decryptBytes.mockImplementation(async (payload: { cipher: string }) => (
          payload.cipher === 'row-3' ? stalled.promise : new Uint8Array([1])
        ))
        await realPuller.loadState()

        await realPuller.process(page([entry(1, { itemId: A })]))
        // B applies, then C stalls while the save page 1 armed comes due
        const second = realPuller.process(page([entry(2, { itemId: B }), entry(3, { itemId: C })]))
        await vi.waitFor(() => expect(keys.decryptBytes).toHaveBeenCalledTimes(3))
        await vi.advanceTimersByTimeAsync(1500)
        await vi.waitFor(() => expect(cursorStore.save).toHaveBeenCalled())

        expect(stored.cursor).toBe(1)
        const records = await db.getAll<ItemSyncRecord>(SYNC_LOG_STORES.items)
        const pulled = records.filter(record => record.pulledAt !== undefined).map(record => record.itemId)
        expect(pulled).toContain(A)

        stalled.resolve(new Uint8Array([1]))
        await second
        expect(realPuller.cursor).toBe(3)
      })
    })
  })

  describe('rewind', () => {
    it('reads the whole log again after catching up, applying its own rows too', async () => {
      await puller.process(page([entry(1)]))
      puller.recordOwnPushes([{ itemId: ITEM, seq: 2 }])
      incoming.apply.mockClear()

      await puller.rewind()

      expect(stored).toEqual({ cursor: 0, lastPullAt: null })
      expect(puller.cursor).toBe(0)
      expect(puller.isCaughtUp).toBe(false)
      expect(puller.dropPageIfBehind(page([entry(1), entry(2)]))).toBe(true)
      manifest.fetch()
      await puller.process(page([entry(1), entry(2)]))
      expect(incoming.apply).toHaveBeenCalledTimes(2)
      expect(puller.cursor).toBe(2)
    })

    it('isn\'t undone by a save in flight, or one that comes due later', async () => {
      const records = Promise.withResolvers<void>()
      itemSyncState.save.mockReturnValueOnce(records.promise)
      await puller.process(page([entry(1)]))
      const saving = puller.shutdown()
      await vi.waitFor(() => expect(itemSyncState.save).toHaveBeenCalled())

      const rewinding = puller.rewind()
      records.resolve()
      await Promise.all([saving, rewinding])
      expect(cursorStore.save.mock.calls.map(([position]) => position.cursor)).toEqual([1, 0])

      await puller.shutdown()
      expect(stored).toEqual({ cursor: 0, lastPullAt: null })
    })

    it('stays where it was when the position can\'t be saved', async () => {
      await puller.process(page([entry(1)]))
      cursorStore.save.mockRejectedValueOnce(new Error('disk full'))

      await expect(puller.rewind()).rejects.toThrow('disk full')

      expect(puller.cursor).toBe(1)
      expect(puller.isCaughtUp).toBe(true)
    })
  })

  it('saves nothing on a shutdown that clears local data', async () => {
    await puller.process(page([entry(1)]))
    cursorStore.save.mockClear()

    await puller.shutdown({ clearLocalData: true })

    expect(cursorStore.save).not.toHaveBeenCalled()
  })
})
