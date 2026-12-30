import type { Mock } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import type { ItemId, SyncLogEntry } from '@vault/shared'
import type { KeyProvider } from '../keys/Keyring'
import { ItemReconciler, MAX_PULL_RETRIES, type ItemReconcilerDeps, type ParkedEntry } from './ItemReconciler'
import { IncomingChanges, type IncomingChangesDeps } from './IncomingChanges'
import { ItemSyncState } from './ItemSyncState'
import type { FetchOutcome } from './ManifestHydrator'
import { SyncSessionState } from './SyncSessionState'
import type { ItemSyncRecord } from './stores/itemSyncRecords'
import { SyncLogDatabase } from './stores/SyncLogDatabase'
import { SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { GAP_HEAL_DELAYS, SYNC_TIMEOUTS } from '../shared/syncConfig'

type AnyMock = Mock<(...args: any[]) => any>

const ITEM = 'item-1' as ItemId

/** A fetch that comes to these outcomes, or `merged` for every item it's asked for */
function fetchWith(outcome: FetchOutcome = 'merged') {
  return async function* fetch(itemIds: ItemId[]) {
    yield new Map(itemIds.map(itemId => [itemId, outcome]))
  }
}

/** A fetch whose request fails, after it has merged the given items */
function failingFetch(...merged: ItemId[]) {
  return async function* fetch() {
    if (merged.length > 0) yield new Map(merged.map(itemId => [itemId, 'merged']))
    throw new Error('offline')
  }
}

function entry(seq: number, kver = '1'): SyncLogEntry {
  return { seq, itemId: ITEM, encryptedMessage: { iv: 'iv', cipher: `row-${seq}`, kver }, createdAt: 0 }
}

describe('ItemReconciler', () => {
  let db: SyncLogDatabase
  let keys: { hasKey: AnyMock; decryptBytes: AnyMock }
  let docStore: { getMissingDeps: AnyMock; flushToStorage: AnyMock }
  let indexManager: { listTombstoneIds: AnyMock }
  let incoming: { apply: AnyMock; indexApplied: AnyMock }
  let itemSyncState: { save: AnyMock }
  let recoveryManager: {
    quarantine: AnyMock
    reportDecryptionFailure: AnyMock
    resolveQuarantines: AnyMock
    listRecoveryItems: AnyMock
  }
  let fetchSnapshots: AnyMock
  let onWorkDue: AnyMock
  let onHealingChange: AnyMock
  let reconciler: ItemReconciler

  function createReconciler(overrides: Partial<ItemReconcilerDeps> = {}): ItemReconciler {
    return new ItemReconciler({
      db,
      keys: keys as unknown as KeyProvider,
      docStore: docStore as unknown as ItemReconcilerDeps['docStore'],
      indexManager: indexManager as unknown as ItemReconcilerDeps['indexManager'],
      incoming: incoming as unknown as ItemReconcilerDeps['incoming'],
      itemSyncState,
      recoveryManager: recoveryManager as unknown as ItemReconcilerDeps['recoveryManager'],
      fetchSnapshots,
      onWorkDue,
      onKeyVersionMissing: vi.fn(),
      onHealingChange,
      ...overrides,
    })
  }

  const parked = () => db.getAll<ParkedEntry>(SYNC_LOG_STORES.parked)

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    db = new SyncLogDatabase('account-1')
    keys = {
      hasKey: vi.fn().mockReturnValue(true),
      decryptBytes: vi.fn(async () => new Uint8Array([1])),
    }
    docStore = {
      getMissingDeps: vi.fn().mockResolvedValue([]),
      flushToStorage: vi.fn().mockResolvedValue(undefined),
    }
    indexManager = { listTombstoneIds: vi.fn().mockResolvedValue([]) }
    incoming = { apply: vi.fn().mockResolvedValue(true), indexApplied: vi.fn().mockResolvedValue(undefined) }
    itemSyncState = { save: vi.fn().mockResolvedValue(undefined) }
    recoveryManager = {
      quarantine: vi.fn().mockResolvedValue(undefined),
      reportDecryptionFailure: vi.fn().mockResolvedValue(undefined),
      resolveQuarantines: vi.fn().mockResolvedValue(undefined),
      listRecoveryItems: vi.fn().mockResolvedValue([]),
    }
    fetchSnapshots = vi.fn(fetchWith())
    onWorkDue = vi.fn()
    onHealingChange = vi.fn()
    reconciler = createReconciler()
  })

  afterEach(async () => {
    await db.close()
  })

  it('keeps the row\'s ciphertext as it arrived', async () => {
    await reconciler.park(entry(1), 'missingDeps')

    expect(await parked()).toEqual([expect.objectContaining({
      seq: 1,
      itemId: ITEM,
      encryptedMessage: entry(1).encryptedMessage,
      reason: 'missingDeps',
    })])
  })

  it('fetches the snapshot at once, applies parked rows in order, and clears them', async () => {
    await reconciler.park(entry(2), 'missingDeps')
    await reconciler.park(entry(1), 'missingDeps')

    await reconciler.runDue()

    expect(fetchSnapshots).toHaveBeenCalledWith([ITEM], undefined)
    expect(keys.decryptBytes.mock.calls.map(([payload]) => payload.cipher)).toEqual(['row-1', 'row-2'])
    expect(await parked()).toEqual([])
    expect(recoveryManager.resolveQuarantines).toHaveBeenCalledWith([ITEM], new Set(['missingChanges']))
    expect(onHealingChange).toHaveBeenLastCalledWith(false)
  })

  it('fetches a refused item\'s snapshot at the next poll, without asking for one or showing it as healing', async () => {
    reconciler.fetchAtNextPoll(ITEM)

    expect(onWorkDue).not.toHaveBeenCalled()
    expect(onHealingChange).not.toHaveBeenCalled()

    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledExactlyOnceWith([ITEM], undefined)
  })

  it('still makes a fetch asked for while the item was healing', async () => {
    const healing = Promise.withResolvers<string[]>()
    docStore.getMissingDeps.mockReturnValueOnce(healing.promise)
    reconciler.reconcile(ITEM, { fetch: true })
    const run = reconciler.runDue()
    await vi.waitFor(() => expect(docStore.getMissingDeps).toHaveBeenCalled())

    reconciler.reconcile(ITEM, { fetch: true })
    healing.resolve([])
    await run
    expect(fetchSnapshots).toHaveBeenCalledTimes(1)

    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledTimes(2)
    expect(onHealingChange).toHaveBeenLastCalledWith(false)

    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['the user retries it', () => reconciler.reconcile(ITEM, { fetch: true })],
    ['a new key arrives', () => reconciler.onKeyringUpdated()],
    ['the server refuses an upload over it', () => reconciler.fetchAtNextPoll(ITEM)],
  ])('fetches an item again at the next run when %s during a fetch that doesn\'t merge it', async (_, ask) => {
    const response = Promise.withResolvers<void>()
    fetchSnapshots.mockImplementation(async function* fetch(itemIds: ItemId[]) {
      await response.promise
      yield* fetchWith('unmerged')(itemIds)
    })
    reconciler.reconcile(ITEM, { fetch: true })
    const run = reconciler.runDue()
    await vi.waitFor(() => expect(fetchSnapshots).toHaveBeenCalledTimes(1))

    ask()
    response.resolve()
    await run
    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledTimes(2)

    // Nothing asked during that one, so the next waits for the backoff
    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledTimes(2)
  })

  it('still makes a fetch that failed as a whole after a manifest sync fetched the item', async () => {
    fetchSnapshots.mockImplementationOnce(failingFetch())
    reconciler.reconcile(ITEM, { fetch: true })
    await expect(reconciler.runDue()).rejects.toThrow('offline')

    await reconciler.fetchMissing([ITEM], [ITEM])
    await reconciler.runDue()

    expect(fetchSnapshots).toHaveBeenCalledTimes(3)
  })

  it('stores the healed docs before deleting their rows', async () => {
    const other = 'item-2' as ItemId
    await reconciler.park(entry(1), 'missingDeps')
    await reconciler.park({ ...entry(2), itemId: other }, 'missingDeps')
    const remove = vi.spyOn(db, 'delete')

    await reconciler.runDue()

    expect(docStore.flushToStorage).toHaveBeenCalledTimes(1)
    expect(docStore.flushToStorage).toHaveBeenCalledWith([ITEM, other])
    expect(docStore.flushToStorage.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0])
    expect(await parked()).toEqual([])
  })

  it('stores the S2 records applying the rows set after the docs and before deleting the rows', async () => {
    await reconciler.park(entry(1), 'missingDeps')
    const remove = vi.spyOn(db, 'delete')

    await reconciler.runDue()

    expect(itemSyncState.save).toHaveBeenCalledTimes(1)
    expect(docStore.flushToStorage.mock.invocationCallOrder[0]).toBeLessThan(itemSyncState.save.mock.invocationCallOrder[0])
    expect(itemSyncState.save.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0])
  })

  it('keeps the rows when the S2 records fail to store', async () => {
    itemSyncState.save.mockRejectedValueOnce(new Error('IndexedDB write failed'))
    await reconciler.park(entry(1), 'missingDeps')

    await expect(reconciler.runDue()).rejects.toThrow('IndexedDB write failed')
    expect(await parked()).toHaveLength(1)

    await reconciler.runDue()
    expect(await parked()).toEqual([])
  })

  // C1: the cursor passed a parked row long ago, so once it's deleted only S2's record covers its change
  it('has pulledAt saved for an item whose parked rows it deleted', async () => {
    const state = new ItemSyncState({ db, session: new SyncSessionState(), now: () => 100 })
    const realIncoming = new IncomingChanges({
      docStore: {
        applyIncomingChanges: vi.fn(async () => ({ status: 'applied', addedChanges: true })),
        flushToStorage: vi.fn().mockResolvedValue(undefined),
        getAutomergeItem: vi.fn(async (itemId: ItemId) => ({ id: itemId })),
      } as unknown as IncomingChangesDeps['docStore'],
      indexManager: { addItemIds: vi.fn().mockResolvedValue(undefined), removeItemIds: vi.fn().mockResolvedValue(undefined) },
      itemSyncState: state,
      onItemApplied: vi.fn(),
      onItemsDeleted: vi.fn().mockResolvedValue(undefined),
      isUnindexed: () => false,
    })
    reconciler = createReconciler({ incoming: realIncoming, itemSyncState: state })
    await reconciler.park(entry(1), 'missingDeps')

    await reconciler.runDue()

    expect(await parked()).toEqual([])
    expect(await db.getAll<ItemSyncRecord>(SYNC_LOG_STORES.items)).toEqual([{ itemId: ITEM, pulledAt: 100 }])
    await state.shutdown({ clearLocalData: true })
  })

  it('indexes the items it healed once their rows are applied', async () => {
    await reconciler.park(entry(1), 'missingDeps')

    await reconciler.runDue()

    expect(incoming.indexApplied).toHaveBeenCalledTimes(1)
    expect(incoming.indexApplied.mock.invocationCallOrder[0]).toBeGreaterThan(incoming.apply.mock.invocationCallOrder[0])
  })

  it('keeps the rows when their docs fail to store, and deletes them once a later run stores them', async () => {
    docStore.flushToStorage.mockRejectedValueOnce(new DOMException('The disk is full', 'QuotaExceededError'))
    await reconciler.park(entry(1), 'missingDeps')

    await expect(reconciler.runDue()).rejects.toThrow('The disk is full')
    expect(await parked()).toHaveLength(1)
    expect(recoveryManager.resolveQuarantines).not.toHaveBeenCalled()

    await reconciler.runDue()
    expect(incoming.apply).toHaveBeenCalledTimes(2)
    expect(await parked()).toEqual([])
    expect(recoveryManager.resolveQuarantines).toHaveBeenCalledWith([ITEM], new Set(['missingChanges']))
  })

  it('stores nothing while dependencies are missing', async () => {
    incoming.apply.mockResolvedValue(false)
    await reconciler.park(entry(1), 'missingDeps')

    await reconciler.runDue()

    expect(docStore.flushToStorage).not.toHaveBeenCalled()
    expect(await parked()).toHaveLength(1)
  })

  it('reads the parked rows once per run, however many items are due', async () => {
    const items = ['item-a', 'item-b', 'item-c'] as ItemId[]
    for (const [index, itemId] of items.entries()) {
      await reconciler.park({ ...entry(index + 1), itemId }, 'missingDeps')
    }
    const getAll = vi.spyOn(db, 'getAll')

    await reconciler.runDue()

    expect(getAll).toHaveBeenCalledTimes(1)
    expect(await parked()).toEqual([])
    expect(recoveryManager.resolveQuarantines).toHaveBeenCalledTimes(items.length)
  })

  it.each([
    ['still waits for its key', () => keys.hasKey.mockImplementation((kver: string) => kver === '1')],
    ["still won't decrypt", () => keys.decryptBytes.mockImplementation(async ({ cipher }: { cipher: string }) => {
      if (cipher === 'row-2') throw new Error('bad tag')
      return new Uint8Array([1])
    })],
    ["still won't apply", () => incoming.apply.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('refused'))],
  ])('keeps working on an item while one of its rows %s', async (_case, breakSecondRow) => {
    await reconciler.park(entry(1), 'missingDeps')
    await reconciler.park(entry(2, '2'), 'missingDeps')
    breakSecondRow()

    await reconciler.runDue()

    expect((await parked()).map(row => row.seq)).toEqual([2])
    expect(recoveryManager.resolveQuarantines).not.toHaveBeenCalled()
    expect(onHealingChange).toHaveBeenLastCalledWith(true)
  })

  it('does not fetch a snapshot for a missing key', async () => {
    keys.hasKey.mockReturnValue(false)
    await reconciler.park(entry(1, '2'), 'missingKey')

    await reconciler.runDue()

    expect(fetchSnapshots).not.toHaveBeenCalled()
    expect(await parked()).toHaveLength(1)
    expect(recoveryManager.quarantine).not.toHaveBeenCalled()
    expect(recoveryManager.reportDecryptionFailure).not.toHaveBeenCalled()
  })

  it('applies a missing-key row after a keyring update', async () => {
    keys.hasKey.mockReturnValue(false)
    await reconciler.park(entry(1, '2'), 'missingKey')
    await reconciler.runDue()

    keys.hasKey.mockReturnValue(true)
    reconciler.onKeyringUpdated()
    await reconciler.runDue()

    expect(onWorkDue).toHaveBeenCalled()
    expect(incoming.apply).toHaveBeenCalledTimes(1)
    expect(await parked()).toEqual([])
  })

  it.each([
    ['lacks earlier changes', () => incoming.apply.mockResolvedValue(false)],
    ['won\'t apply', () => incoming.apply.mockRejectedValue(new Error('cannot load'))],
  ])('fetches the snapshot before telling the user of a row that waited for its key and then %s', async (_, fail) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      keys.hasKey.mockReturnValue(false)
      await reconciler.park(entry(1, '2'), 'missingKey')
      vi.advanceTimersByTime(SYNC_TIMEOUTS.missingChangesQuarantine)
      keys.hasKey.mockReturnValue(true)
      fail()

      await reconciler.runDue()
      expect(fetchSnapshots).not.toHaveBeenCalled()
      expect(recoveryManager.quarantine).not.toHaveBeenCalled()

      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledExactlyOnceWith([ITEM], undefined)
      expect(recoveryManager.quarantine).toHaveBeenCalledExactlyOnceWith(ITEM, 'missingChanges', expect.anything())
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps rows while dependencies are missing, and retries on backoff', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      incoming.apply.mockResolvedValue(false)
      await reconciler.park(entry(1), 'missingDeps')

      await reconciler.runDue()
      expect(await parked()).toHaveLength(1)

      await reconciler.runDue()
      expect(incoming.apply).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(GAP_HEAL_DELAYS[0])
      await reconciler.runDue()
      expect(incoming.apply).toHaveBeenCalledTimes(2)

      await reconciler.runDue()
      expect(incoming.apply).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(GAP_HEAL_DELAYS[1])
      await reconciler.runDue()
      expect(incoming.apply).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries at once after a later entry for the item, and after a manifest sync', async () => {
    incoming.apply.mockResolvedValue(false)
    await reconciler.park(entry(1), 'missingDeps')
    await reconciler.runDue()

    reconciler.onLogEntry(ITEM)
    await reconciler.runDue()
    expect(incoming.apply).toHaveBeenCalledTimes(2)

    await reconciler.fetchMissing([], [])
    await reconciler.runDue()
    expect(incoming.apply).toHaveBeenCalledTimes(3)
  })

  it('asks for no poll after a manifest sync, since the poll that ran it works on the items', async () => {
    await reconciler.park(entry(1), 'missingDeps')

    await reconciler.fetchMissing([], [])

    expect(onWorkDue).not.toHaveBeenCalled()
  })

  it('re-applies rows without fetching the snapshot again after later rows and a manifest sync', async () => {
    incoming.apply.mockResolvedValue(false)
    await reconciler.park(entry(1), 'missingDeps')
    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledTimes(1)

    await reconciler.park(entry(2), 'missingDeps')
    reconciler.onLogEntry(ITEM)
    await reconciler.runDue()
    await reconciler.fetchMissing([], [])
    await reconciler.runDue()

    expect(fetchSnapshots).toHaveBeenCalledTimes(1)
    expect(incoming.apply).toHaveBeenCalledTimes(5)
  })

  it('fetches the snapshot again on its own backoff while later rows keep arriving', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      incoming.apply.mockResolvedValue(false)
      await reconciler.park(entry(1), 'missingDeps')
      await reconciler.runDue()

      // Rows every 15 s would each push the re-apply backoff on, but not the snapshot's
      for (let elapsed = 0; elapsed < GAP_HEAL_DELAYS[0]; elapsed += 15_000) {
        vi.advanceTimersByTime(15_000)
        reconciler.onLogEntry(ITEM)
        await reconciler.runDue()
      }
      expect(fetchSnapshots).toHaveBeenCalledTimes(2)

      vi.advanceTimersByTime(GAP_HEAL_DELAYS[1] - 1)
      reconciler.onLogEntry(ITEM)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(1)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fetches the snapshot again after a keyring update', async () => {
    incoming.apply.mockResolvedValue(false)
    await reconciler.park(entry(1), 'missingDeps')
    await reconciler.runDue()

    reconciler.onKeyringUpdated()
    await reconciler.runDue()

    expect(fetchSnapshots).toHaveBeenCalledTimes(2)
  })

  it('keeps a row the doc applied while the doc still reports missing dependencies', async () => {
    docStore.getMissingDeps.mockResolvedValue(['missing-hash'])
    await reconciler.park(entry(1), 'missingDeps')

    await reconciler.runDue()

    expect(await parked()).toHaveLength(1)
  })

  it('tells the user after a day, keeps trying, and clears it on a heal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      incoming.apply.mockResolvedValue(false)
      await reconciler.park(entry(1), 'missingDeps')
      await reconciler.runDue()
      expect(recoveryManager.quarantine).not.toHaveBeenCalled()

      vi.advanceTimersByTime(SYNC_TIMEOUTS.missingChangesQuarantine)
      await reconciler.runDue()
      expect(recoveryManager.quarantine).toHaveBeenCalledWith(
        ITEM,
        'missingChanges',
        { code: 'waitingForChanges' },
      )

      incoming.apply.mockResolvedValue(true)
      await reconciler.fetchMissing([], [])
      await reconciler.runDue()
      expect(recoveryManager.resolveQuarantines).toHaveBeenCalledWith([ITEM], new Set(['missingChanges']))
      expect(await parked()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells the user after a day of a row that won\'t apply, keeps the row, and clears it on a heal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      incoming.apply.mockRejectedValue(new Error('Refusing to overwrite'))
      await reconciler.park(entry(1), 'apply')
      await reconciler.runDue()
      expect(recoveryManager.quarantine).not.toHaveBeenCalled()
      expect(await parked()).toHaveLength(1)

      vi.advanceTimersByTime(SYNC_TIMEOUTS.missingChangesQuarantine)
      await reconciler.runDue()
      expect(recoveryManager.quarantine).toHaveBeenCalledWith(
        ITEM,
        'missingChanges',
        { code: 'changesWontApply' },
      )
      expect(await parked()).toHaveLength(1)

      incoming.apply.mockResolvedValue(true)
      await reconciler.fetchMissing([], [])
      await reconciler.runDue()
      expect(recoveryManager.resolveQuarantines).toHaveBeenCalledWith([ITEM], new Set(['missingChanges']))
      expect(await parked()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a deleted item\'s rows and never quarantines it, though its dependencies never come', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      incoming.apply.mockResolvedValue(false)
      await reconciler.park(entry(1), 'missingDeps')
      await reconciler.runDue()
      expect(await parked()).toHaveLength(1)

      indexManager.listTombstoneIds.mockResolvedValue([ITEM])
      vi.advanceTimersByTime(SYNC_TIMEOUTS.missingChangesQuarantine)
      await reconciler.fetchMissing([], [])
      await reconciler.runDue()

      expect(recoveryManager.quarantine).not.toHaveBeenCalled()
      expect(recoveryManager.resolveQuarantines).toHaveBeenCalledWith([ITEM], new Set(['missingChanges']))
      expect(await parked()).toEqual([])
      expect(onHealingChange).toHaveBeenLastCalledWith(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('quarantines a row that never decrypts after the retry limit, and drops it', async () => {
    keys.decryptBytes.mockRejectedValue(new Error('bad tag'))
    await reconciler.park(entry(1), 'decryption')

    for (let attempt = 1; attempt < MAX_PULL_RETRIES; attempt += 1) {
      expect(recoveryManager.reportDecryptionFailure).not.toHaveBeenCalled()
      await reconciler.fetchMissing([], [])
      await reconciler.runDue()
    }

    expect(recoveryManager.reportDecryptionFailure).toHaveBeenCalledWith(ITEM, 'pullDecryption', expect.any(Error))
    expect(await parked()).toEqual([])
    expect(onHealingChange).toHaveBeenLastCalledWith(false)
  })

  it('keeps a row that never decrypts parked until its quarantine is recorded', async () => {
    keys.decryptBytes.mockRejectedValue(new Error('bad tag'))
    recoveryManager.reportDecryptionFailure.mockRejectedValueOnce(new Error('store failed'))
    await reconciler.park(entry(1), 'decryption')
    for (let attempt = 1; attempt < MAX_PULL_RETRIES - 1; attempt += 1) {
      await reconciler.fetchMissing([], [])
      await reconciler.runDue()
    }

    await reconciler.fetchMissing([], [])
    await expect(reconciler.runDue()).rejects.toThrow('store failed')
    expect(await parked()).toHaveLength(1)

    await reconciler.runDue()
    expect(recoveryManager.reportDecryptionFailure).toHaveBeenCalledTimes(2)
    expect(await parked()).toEqual([])
  })

  it('picks up parked entries after a reload', async () => {
    await reconciler.park(entry(1), 'missingDeps')

    const reloaded = createReconciler()
    await reloaded.load()
    await reloaded.runDue()

    expect(fetchSnapshots).toHaveBeenCalledWith([ITEM], undefined)
    expect(await parked()).toEqual([])
  })

  it('fetches a snapshot on request for an indexed item with no local data', async () => {
    reconciler.reconcile(ITEM, { fetch: true })

    expect(onWorkDue).toHaveBeenCalled()
    await reconciler.runDue()

    expect(fetchSnapshots).toHaveBeenCalledWith([ITEM], undefined)
    fetchSnapshots.mockClear()
    await reconciler.runDue()
    expect(fetchSnapshots).not.toHaveBeenCalled()
  })

  it('lets a failed fetch fail the poll, leaving the item for the next one', async () => {
    fetchSnapshots.mockImplementationOnce(failingFetch())
    await reconciler.park(entry(1), 'missingDeps')

    await expect(reconciler.runDue()).rejects.toThrow('offline')

    await reconciler.runDue()
    expect(await parked()).toEqual([])
  })

  it('applies parked rows on request without fetching', async () => {
    await reconciler.park(entry(1), 'missingKey')

    reconciler.reconcile(ITEM, { fetch: false })
    await reconciler.runDue()

    expect(fetchSnapshots).not.toHaveBeenCalled()
    expect(await parked()).toEqual([])
  })

  it('fetches an item on request at once, past its snapshot backoff', async () => {
    await reconciler.park(entry(1), 'missingDeps')
    incoming.apply.mockResolvedValue(false)
    await reconciler.runDue()
    fetchSnapshots.mockClear()

    reconciler.reconcile(ITEM, { fetch: true })
    await reconciler.runDue()

    expect(fetchSnapshots).toHaveBeenCalledWith([ITEM], undefined)
  })

  it('leaves a requested fetch due when it fails as a whole, and makes it at the next run', async () => {
    fetchSnapshots.mockImplementationOnce(failingFetch())
    reconciler.reconcile(ITEM, { fetch: true })

    await expect(reconciler.runDue()).rejects.toThrow('offline')
    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledTimes(2)

    await reconciler.runDue()
    expect(fetchSnapshots).toHaveBeenCalledTimes(2)
  })

  describe('an item whose fetch didn\'t merge its snapshot', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      fetchSnapshots.mockImplementation(fetchWith('unmerged'))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('is fetched again on the backoff until it merges, asking for no poll', async () => {
      reconciler.reconcile(ITEM, { fetch: true })
      await reconciler.runDue()
      onWorkDue.mockClear()
      expect(onHealingChange).toHaveBeenLastCalledWith(true)

      for (const [index, delay] of GAP_HEAL_DELAYS.entries()) {
        vi.advanceTimersByTime(delay - 1)
        await reconciler.runDue()
        expect(fetchSnapshots).toHaveBeenCalledTimes(index + 1)
        if (index === GAP_HEAL_DELAYS.length - 1) fetchSnapshots.mockImplementation(fetchWith())
        vi.advanceTimersByTime(1)
        await reconciler.runDue()
        expect(fetchSnapshots).toHaveBeenCalledTimes(index + 2)
      }

      expect(onWorkDue).not.toHaveBeenCalled()
      expect(onHealingChange).toHaveBeenLastCalledWith(false)
      expect(recoveryManager.quarantine).not.toHaveBeenCalled()
    })

    it('keeps waiting when later rows for it, or its parked rows, apply', async () => {
      await reconciler.park(entry(1), 'missingDeps')
      await reconciler.runDue()
      expect(await parked()).toEqual([])
      reconciler.onLogEntry(ITEM)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(GAP_HEAL_DELAYS[0])
      await reconciler.runDue()

      expect(fetchSnapshots).toHaveBeenCalledTimes(2)
    })

    it('is fetched again at once after a keyring update', async () => {
      reconciler.reconcile(ITEM, { fetch: true })
      await reconciler.runDue()

      reconciler.onKeyringUpdated()
      await reconciler.runDue()

      expect(fetchSnapshots).toHaveBeenCalledTimes(2)
    })

    it('is fetched by a manifest sync whatever its backoff, which goes on from there if that fails too', async () => {
      reconciler.reconcile(ITEM, { fetch: true })
      await reconciler.runDue()

      expect(await reconciler.fetchMissing([ITEM], [ITEM])).toBe(false)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(2)
      expect(onHealingChange).toHaveBeenLastCalledWith(true)

      vi.advanceTimersByTime(GAP_HEAL_DELAYS[1] - 1)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(1)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(3)
    })

    it('doesn\'t count the wait for a fetch towards the day before the user is told of missing changes', async () => {
      reconciler.reconcile(ITEM, { fetch: true })
      await reconciler.runDue()
      vi.advanceTimersByTime(SYNC_TIMEOUTS.missingChangesQuarantine)
      await reconciler.runDue()

      incoming.apply.mockResolvedValue(false)
      await reconciler.park(entry(1), 'missingDeps')
      await reconciler.runDue()
      expect(recoveryManager.quarantine).not.toHaveBeenCalled()

      vi.advanceTimersByTime(SYNC_TIMEOUTS.missingChangesQuarantine)
      await reconciler.runDue()
      expect(recoveryManager.quarantine).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['merged it, or skipped it as quarantined', [ITEM]],
      ['found that the server doesn\'t have it', []],
    ])('is done with after a manifest sync that %s', async (_, serverItemIds) => {
      reconciler.reconcile(ITEM, { fetch: true })
      await reconciler.runDue()

      await reconciler.fetchMissing(serverItemIds, [])
      await reconciler.runDue()

      expect(fetchSnapshots).toHaveBeenCalledTimes(1)
      expect(onHealingChange).toHaveBeenLastCalledWith(false)
    })

    it('is done with at once if the last manifest showed that the server doesn\'t have it', async () => {
      await reconciler.fetchMissing(['item-2' as ItemId], [])

      reconciler.reconcile(ITEM, { fetch: true })
      await reconciler.runDue()

      expect(fetchSnapshots).toHaveBeenCalledTimes(1)
      expect(onHealingChange).toHaveBeenLastCalledWith(false)
    })
  })

  describe('what a manifest sync finds missing', () => {
    const OTHER = 'item-2' as ItemId

    it('is fetched at once, without tracking or showing as healing what merges', async () => {
      expect(await reconciler.fetchMissing([ITEM, OTHER], [ITEM, OTHER])).toBe(true)

      expect(fetchSnapshots).toHaveBeenCalledExactlyOnceWith([ITEM, OTHER], undefined)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(1)
      expect(docStore.getMissingDeps).not.toHaveBeenCalled()
      expect(onHealingChange).not.toHaveBeenCalled()
    })

    it('stays with the reconciler when its fetch fails on its own, and is fetched again on the backoff', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        fetchSnapshots.mockImplementationOnce(fetchWith('unmerged'))
        expect(await reconciler.fetchMissing([ITEM], [ITEM])).toBe(false)

        await reconciler.runDue()
        expect(fetchSnapshots).toHaveBeenCalledTimes(1)
        expect(onHealingChange).toHaveBeenLastCalledWith(true)

        vi.advanceTimersByTime(GAP_HEAL_DELAYS[0])
        await reconciler.runDue()
        expect(fetchSnapshots).toHaveBeenCalledTimes(2)
        expect(onHealingChange).toHaveBeenLastCalledWith(false)
      } finally {
        vi.useRealTimers()
      }
    })

    it('counts as unmerged once quarantined, though it isn\'t fetched again', async () => {
      fetchSnapshots.mockImplementationOnce(fetchWith('quarantined'))

      expect(await reconciler.fetchMissing([ITEM], [ITEM])).toBe(false)

      await reconciler.runDue()
      expect(onHealingChange).not.toHaveBeenCalled()
    })

    it('is fetched again after the log is read if that was asked for, which shows what the snapshot lacks', async () => {
      reconciler.reconcile(ITEM, { fetch: true })

      await reconciler.fetchMissing([ITEM], [ITEM])
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(2)
      expect(onHealingChange).toHaveBeenLastCalledWith(false)

      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledTimes(2)
    })
  })

  it('fetches again only what a run that failed partway hadn\'t merged', async () => {
    const other = 'item-2' as ItemId
    reconciler.reconcile(ITEM, { fetch: true })
    reconciler.reconcile(other, { fetch: true })
    fetchSnapshots.mockImplementationOnce(failingFetch(ITEM))

    await expect(reconciler.runDue()).rejects.toThrow('offline')
    await reconciler.runDue()

    expect(fetchSnapshots).toHaveBeenLastCalledWith([other], undefined)
  })

  describe('quarantined server copies', () => {
    const quarantined = [
      { itemId: 'item-snapshot', kind: 'snapshotDecryption', detail: { code: 'decryptionFailed' } },
      { itemId: 'item-hydration', kind: 'unknown', detail: { code: 'hydrationFailed' } },
      { itemId: 'item-local', kind: 'localDecryption', detail: { code: 'decryptionFailed' } },
      { itemId: 'item-oversized', kind: 'oversized', detail: { code: 'oversized', sizeKb: 400 } },
    ]

    it('fetches the items quarantined for their server copy after a keyring update', async () => {
      recoveryManager.listRecoveryItems.mockResolvedValue(quarantined)

      reconciler.onKeyringUpdated()
      expect(onWorkDue).toHaveBeenCalled()
      await reconciler.runDue()

      expect(fetchSnapshots).toHaveBeenCalledWith(['item-snapshot', 'item-hydration'], undefined)
      expect(onHealingChange).toHaveBeenLastCalledWith(false)

      fetchSnapshots.mockClear()
      await reconciler.runDue()
      expect(recoveryManager.listRecoveryItems).toHaveBeenCalledTimes(1)
      expect(fetchSnapshots).not.toHaveBeenCalled()
    })

    it('reads the quarantines again at the next run when reading them fails', async () => {
      recoveryManager.listRecoveryItems.mockRejectedValueOnce(new Error('IndexedDB read failed'))
      reconciler.onKeyringUpdated()

      await expect(reconciler.runDue()).rejects.toThrow('IndexedDB read failed')

      recoveryManager.listRecoveryItems.mockResolvedValue(quarantined)
      await reconciler.runDue()
      expect(fetchSnapshots).toHaveBeenCalledWith(['item-snapshot', 'item-hydration'], undefined)
    })

    it('reads no quarantines without a keyring update', async () => {
      await reconciler.runDue()

      expect(recoveryManager.listRecoveryItems).not.toHaveBeenCalled()
    })
  })
})
