import { MAX_FETCH_RESPONSE_CHARS } from '@vault/shared'
import { ItemReconciler } from './ItemReconciler'
import { SnapshotFetcher } from './SnapshotFetcher'
import { ManifestSyncManager, type ManifestSyncRequest } from './ManifestSyncManager'
import { SyncSessionState } from './SyncSessionState'
import { SnapshotSchedule } from './SnapshotSchedule'
import { RecoveryManager } from './RecoveryManager'
import { ClientEventHub } from './SyncEventHub'
import { SyncApiClient } from './SyncApiClient'
import type { ItemId } from '@vault/shared'
import * as Automerge from '@automerge/automerge/slim'
import { AbortError } from '../utils/abort'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

// Mock dependencies
const mockListItemIds = vi.fn()
const mockListTombstoneIds = vi.fn()
const mockRemoveItemIds = vi.fn()
const mockHydrateAutomergeDocumentBinary = vi.fn()
const mockGetMetadata = vi.fn()
const mockAddItemIds = vi.fn()
const mockGetLastManifestSyncTime = vi.fn()
const mockUpdateLastManifestSyncTime = vi.fn()

const mockFetchManifest = vi.fn()
const mockFetchSnapshotsByIds = vi.fn()
import { createMockKeyProvider, createMockVault, spyOnVaultTrpc } from './__test__/testUtils'
import { spyOnExports } from '../../test/moduleMocks'
import * as docStoreModule from './docStore'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'
import * as runtimeModule from '../keys/runtime'

/** Never opened, as its functions are mocked */
const recoveryStore = manualRecoveryStoreModule.createManualRecoveryStore('acc-123')

const mockVault = createMockVault()
const keys = createMockKeyProvider(mockVault)
const {
  decryptBytes: mockDecryptBytes,
  hasVaultKey: mockHasVaultKey,
  waitForKeyVersion: mockWaitForKeyVersion,
} = mockVault
const mockReadManualRecoveryEntries = vi.fn().mockResolvedValue([])
const mockHasApiAuthToken = vi.fn()
beforeEach(() => {
  spyOnExports(docStoreModule, {
    AutomergeDocStore: vi.fn().mockImplementation(() => ({
      hydrateAutomergeDocumentBinary: mockHydrateAutomergeDocumentBinary,
    })),
    AutomergeIndexManager: vi.fn().mockImplementation(() => ({
      listItemIds: mockListItemIds,
      listTombstoneIds: mockListTombstoneIds,
      removeItemIds: mockRemoveItemIds,
      getMetadata: mockGetMetadata,
      addItemIds: mockAddItemIds,
      getLastManifestSyncTime: mockGetLastManifestSyncTime,
      updateLastManifestSyncTime: mockUpdateLastManifestSyncTime,
    })),
  })
  // The mocks return the procedures' data without the `success` flag the server adds
  spyOnVaultTrpc({
    fetchManifest: async (...args: any[]) => ({ success: true, ...await mockFetchManifest(...args) }),
    fetchSnapshotsByIds: async (...args: any[]) => ({ success: true, ...await mockFetchSnapshotsByIds(...args) }),
  })
  spyOnExports(manualRecoveryStoreModule, {
    readManualRecoveryEntries: (...args: any[]) => mockReadManualRecoveryEntries(...args),
    readManualRecoveryCount: async () => 0,
  })
  spyOnExports(runtimeModule, {
    setApiAuthToken: vi.fn(),
    hasApiAuthToken: () => mockHasApiAuthToken(),
    getApiAuthToken: () => (mockHasApiAuthToken() ? 'session-token' : ''),
  })
})

/** A manager whose snapshots a real reconciler and fetcher fetch, taking their deps from the same object */
function createManager(given: any): ManifestSyncManager {
  const deps = {
    onDecryptionFailure: vi.fn(),
    onItemsSettled: vi.fn(),
    onLocalChangesFound: vi.fn(),
    onKeyVersionMissing: vi.fn(),
    onMigrationRequired: vi.fn(),
    onRepeatedHydrationError: vi.fn(),
    onHealingChange: vi.fn(),
    onSyncedWithoutFailures: vi.fn(),
    ...given,
  }
  const fetcher = new SnapshotFetcher(deps)
  const reconciler = new ItemReconciler({
    ...deps,
    fetchSnapshots: (itemIds, signal) => fetcher.fetchSnapshots(itemIds, signal),
  })
  return new ManifestSyncManager({ reconciler, ...deps })
}

/** A sync as a poll runs one that's requested */
function sync(manager: ManifestSyncManager, request: ManifestSyncRequest = {}, signal = new AbortController().signal) {
  manager.request(request)
  return manager.runDue(signal)
}

/** A session that has shut down, in which nothing may reach the server */
function shutDownSession(): SyncSessionState {
  const session = new SyncSessionState()
  session.markShutdown()
  return session
}

describe('ManifestSyncManager', () => {
  let manifestSyncManager: ManifestSyncManager
  let storeItemsSpy: any
  let applyServerDeletesSpy: any
  let migrateLegacySettingsSpy: any
  let depsObj: {
    accountId: string
    session: SyncSessionState
    docStore: any
    indexManager: any
    snapshotSchedule: any
    itemSyncState: any
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockVault.reset()

    const mockDocStore = {
      hydrateAutomergeDocumentBinary: mockHydrateAutomergeDocumentBinary,
      flushToStorage: vi.fn().mockResolvedValue(undefined),
      readLoadedDoc: vi.fn(),
    } as any

    const mockIndexManager = {
      listItemIds: mockListItemIds,
      listTombstoneIds: mockListTombstoneIds,
      removeItemIds: mockRemoveItemIds,
      getMetadata: mockGetMetadata,
      addItemIds: mockAddItemIds,
      getLastManifestSyncTime: mockGetLastManifestSyncTime,
      updateLastManifestSyncTime: mockUpdateLastManifestSyncTime,
    } as any

    const trackedItems = vi.fn().mockReturnValue([])
    const mockSnapshotSchedule = {
      deleteDirtyItem: vi.fn(),
      markItemDirty: vi.fn(),
      requestNow: vi.fn(),
    } as any

    storeItemsSpy = vi.fn().mockResolvedValue([])
    applyServerDeletesSpy = vi.fn().mockResolvedValue([])
    migrateLegacySettingsSpy = vi.fn().mockResolvedValue(undefined)

    depsObj = {
      accountId: 'acc-123',
      session: new SyncSessionState(),
      docStore: mockDocStore,
      indexManager: mockIndexManager,
      snapshotSchedule: mockSnapshotSchedule,
      keys,
      storeItems: storeItemsSpy,
      applyServerDeletes: applyServerDeletesSpy,
      legacy: { migrateSettings: migrateLegacySettingsSpy },
      recoveryManager: new RecoveryManager({ store: recoveryStore, eventHub: new ClientEventHub() }),
      apiClient: new SyncApiClient(),
      itemSyncState: {
        // Not the state's own: the items it has base versions for, as tests set them
        trackedItems,
        listBaseVersions: vi.fn().mockImplementation(() => new Map(
          ((trackedItems() ?? []) as Array<[ItemId, number]>).map(([id]) => [id, 1]),
        )),
        recordMerged: vi.fn().mockResolvedValue(undefined),
        listUnconfirmedPulls: vi.fn().mockReturnValue(new Map()),
        confirmPulledChanges: vi.fn().mockResolvedValue(undefined),
        dirtyCount: 0,
        noteServerVersion: vi.fn().mockReturnValue(true),
        listWithServerHeads: vi.fn().mockReturnValue([]),
      },
    } as any

    manifestSyncManager = createManager(depsObj as any)

    // Default mock behaviors
    mockListItemIds.mockResolvedValue([])
    mockListTombstoneIds.mockResolvedValue([])
    mockRemoveItemIds.mockResolvedValue(undefined)
    mockHasApiAuthToken.mockReturnValue(true)
    mockGetMetadata.mockResolvedValue({})
    mockGetLastManifestSyncTime.mockResolvedValue(0)
    mockUpdateLastManifestSyncTime.mockResolvedValue(undefined)
    mockHydrateAutomergeDocumentBinary.mockResolvedValue(undefined)
    mockHasVaultKey.mockReturnValue(true)
    mockWaitForKeyVersion.mockResolvedValue(true)
    mockReadManualRecoveryEntries.mockResolvedValue([])
  })

  describe('once the session has shut down', () => {
    it('stops the poll, with nothing requested, and never talks to the server', async () => {
      const manager = createManager({ ...depsObj, session: shutDownSession() })

      await expect(manager.sync(new AbortController().signal)).rejects.toThrow(AbortError)
      await expect(manager.runDue(new AbortController().signal)).rejects.toThrow(AbortError)
      expect(manager.getDueAt()).toBeUndefined()

      expect(mockFetchManifest).not.toHaveBeenCalled()
      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
    })
  })

  describe('running in a poll', () => {
    const MINUTE = 60 * 1000
    const signal = () => new AbortController().signal

    afterEach(() => {
      vi.useRealTimers()
    })

    it('runs nothing while nothing is requested and the periodic sync is not due', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now() - 59 * MINUTE)

      expect(await manifestSyncManager.runDue(signal())).toBeNull()

      expect(mockFetchManifest).not.toHaveBeenCalled()
    })

    it('runs the periodic sync an hour after the last clean one, from any session', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now() - 60 * MINUTE)
      mockFetchManifest.mockResolvedValue({ manifest: [] })

      expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: true })

      expect(mockFetchManifest).toHaveBeenCalledTimes(1)
    })

    it('waits the interval after a sync in which items failed', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-2', version: 1 }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [], deferred: ['item-2'] })

      expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: false })
      expect(mockUpdateLastManifestSyncTime).not.toHaveBeenCalled()
      expect(manifestSyncManager.getDueAt()).toBe(Date.now() + SYNC_TIMEOUTS.manifestSyncInterval)
      expect(await manifestSyncManager.runDue(signal())).toBeNull()

      vi.setSystemTime(Date.now() + SYNC_TIMEOUTS.manifestSyncInterval)
      await manifestSyncManager.runDue(signal())

      expect(mockFetchManifest).toHaveBeenCalledTimes(2)
    })

    it('is due an interval after a clean sync, since it fetched the manifest then too', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockListItemIds.mockResolvedValue(['item-1'])
      mockFetchManifest.mockResolvedValue({ manifest: [] })

      await sync(manifestSyncManager)

      expect(manifestSyncManager.getDueAt()).toBe(Date.now() + SYNC_TIMEOUTS.manifestSyncInterval)
    })

    it('is due at once when the last clean sync was recorded by a clock that was ahead', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now() + 365 * 24 * 60 * MINUTE)
      mockFetchManifest.mockResolvedValue({ manifest: [] })

      expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: true })

      expect(mockUpdateLastManifestSyncTime).toHaveBeenCalledWith(Date.now())
      expect(manifestSyncManager.getDueAt()).toBe(Date.now() + SYNC_TIMEOUTS.manifestSyncInterval)
    })

    it('is due at once when the clock is put back after a sync this session', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockListItemIds.mockResolvedValue(['item-1'])
      mockFetchManifest.mockResolvedValue({ manifest: [] })
      const realTime = Date.now()
      vi.setSystemTime(realTime + 365 * 24 * 60 * MINUTE)
      await sync(manifestSyncManager)

      vi.setSystemTime(realTime)

      expect(manifestSyncManager.getDueAt()).toBeLessThanOrEqual(realTime)
      expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: true })
      expect(await manifestSyncManager.runDue(signal())).toBeNull()
    })

    it('still retries only hourly when items fail after the clock is put back', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now() + 365 * 24 * 60 * MINUTE)
      mockFetchManifest.mockResolvedValue({ manifest: [{ itemId: 'item-2', version: 1 }] })
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [], deferred: ['item-2'] })

      expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: false })

      expect(manifestSyncManager.getDueAt()).toBe(Date.now() + SYNC_TIMEOUTS.manifestSyncInterval)
      expect(await manifestSyncManager.runDue(signal())).toBeNull()
    })

    it('is due now while a sync is requested', async () => {
      manifestSyncManager.request()

      expect(manifestSyncManager.getDueAt(1234)).toBe(1234)
    })

    it('runs soon after a clean sync when one is requested', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now())
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 1, modifiedAt: 0, isDeleted: false }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [] })
      const reconciler = { fetchMissing: vi.fn().mockResolvedValue(false) }
      const manager = createManager({ ...depsObj, reconciler })

      await sync(manager)

      expect(mockFetchManifest).toHaveBeenCalledTimes(1)
      expect(reconciler.fetchMissing.mock.calls).toEqual([[['item-1'], ['item-1'], expect.any(AbortSignal)]])
    })

    it('runs one sync for several requests', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now())
      mockFetchManifest.mockResolvedValue({ manifest: [] })
      manifestSyncManager.request()
      manifestSyncManager.request()

      expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: true })
      expect(await manifestSyncManager.runDue(signal())).toBeNull()

      expect(mockFetchManifest).toHaveBeenCalledTimes(1)
    })

    // Rule 4: the poll fails and backs off, and tries again next time
    it('throws when the manifest cannot be fetched, keeping the request', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockFetchManifest.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      manifestSyncManager.request()

      await expect(manifestSyncManager.runDue(signal())).rejects.toThrow('Failed to fetch')

      mockGetLastManifestSyncTime.mockResolvedValue(Date.now())
      mockFetchManifest.mockResolvedValue({ manifest: [] })
      expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: true })
    })

    it('throws when the manifest cannot be fetched on a device with no items', async () => {
      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockRejectedValue(new Error('Network offline'))

      await expect(sync(manifestSyncManager)).rejects.toThrow('Network offline')
    })

    it('doesn\'t count a sync that merged only some items as a success', async () => {
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 1 }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [], deferred: ['item-1'] })

      expect(await sync(manifestSyncManager)).toMatchObject({ success: false })
    })

    it('fails when a snapshot request fails as a whole, so the poll backs off (rule 4)', async () => {
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 1 }],
      })
      mockFetchSnapshotsByIds.mockRejectedValue({ message: 'boom', data: { httpStatus: 500 } })

      await expect(sync(manifestSyncManager)).rejects.toMatchObject({ message: 'boom' })
      expect(mockUpdateLastManifestSyncTime).not.toHaveBeenCalled()
    })

    it('is still due after a periodic sync whose snapshot request fails as a whole', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now() - 60 * MINUTE)
      mockFetchManifest.mockResolvedValue({ manifest: [{ itemId: 'item-1', version: 1 }] })
      mockFetchSnapshotsByIds.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      await expect(manifestSyncManager.runDue(signal())).rejects.toThrow('Failed to fetch')

      expect(manifestSyncManager.getDueAt()).toBeLessThanOrEqual(Date.now())
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [{ item: 'item-1', metadata: { deleted: true } }] })
      expect(await manifestSyncManager.runDue(signal())).toEqual({ success: true })
    })

    it('throws when the quarantined items cannot be read, applying and uploading nothing (rule 4)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockListItemIds.mockResolvedValue(['item-deleted', 'item-local'])
      mockGetLastManifestSyncTime.mockResolvedValue(Date.now() - 60 * MINUTE)
      // One item to delete, one to fetch and one to upload
      depsObj.itemSyncState.dirtyCount = 1
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-deleted', version: 2, isDeleted: true }, { itemId: 'item-new', version: 1 }],
      })
      mockReadManualRecoveryEntries.mockRejectedValueOnce(new Error('Read failed'))

      await expect(manifestSyncManager.runDue(signal())).rejects.toThrow('Read failed')

      expect(applyServerDeletesSpy).not.toHaveBeenCalled()
      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      expect(depsObj.itemSyncState.recordMerged).not.toHaveBeenCalled()
      expect(depsObj.snapshotSchedule.markItemDirty).not.toHaveBeenCalled()
      expect(depsObj.snapshotSchedule.requestNow).not.toHaveBeenCalled()
      expect(mockUpdateLastManifestSyncTime).not.toHaveBeenCalled()
      expect(manifestSyncManager.getDueAt()).toBeLessThanOrEqual(Date.now())

      // The same sync does all of that once the entries can be read
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [] })
      await manifestSyncManager.runDue(signal())
      expect(applyServerDeletesSpy).toHaveBeenCalledWith(['item-deleted'])
      expect(mockFetchSnapshotsByIds).toHaveBeenCalled()
      expect(depsObj.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-local', 0)
      expect(depsObj.snapshotSchedule.requestNow).toHaveBeenCalled()
    })

    it('does nothing that relies on the server\'s snapshots until every fetch is done, nor if one throws', async () => {
      const order: string[] = []
      const note = (step: string) => async () => { order.push(step) }
      const reconciler = { fetchMissing: vi.fn(async () => {
        await Promise.resolve()
        order.push('fetched')
        return true
      }) }
      const manager = createManager({
        ...depsObj,
        reconciler,
        legacy: { migrateSettings: note('settings') },
        onSyncedWithoutFailures: note('clean'),
      })
      depsObj.itemSyncState.dirtyCount = 1
      depsObj.itemSyncState.noteServerVersion.mockImplementation(note('held'))
      depsObj.itemSyncState.listWithServerHeads.mockImplementation(() => {
        order.push('stranded')
        return []
      })
      depsObj.snapshotSchedule.requestNow.mockImplementation(note('uploads due'))
      mockUpdateLastManifestSyncTime.mockImplementation(note('time'))
      mockFetchManifest.mockResolvedValue({ manifest: [{ itemId: 'item-1', version: 1 }] })

      reconciler.fetchMissing.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      await expect(sync(manager)).rejects.toThrow('Failed to fetch')
      expect(order).toEqual([])

      await sync(manager)
      expect(order).toEqual(['fetched', 'held', 'stranded', 'uploads due', 'settings', 'time', 'clean'])
    })

    describe('requests', () => {
      const FETCH_FAILED = 'Failed to fetch'

      beforeEach(() => {
        mockListItemIds.mockResolvedValue(['item-1'])
        mockGetLastManifestSyncTime.mockResolvedValue(Date.now())
        mockFetchManifest.mockResolvedValue({ manifest: [] })
      })

      /** Whether a sync is requested. The periodic one is never due at this time. */
      const isRequested = (manager = manifestSyncManager) => manager.getDueAt(1234) === 1234

      it.each([false, true])('uses up a request with one sync (force: %s)', async force => {
        manifestSyncManager.request({ force })
        expect(isRequested()).toBe(true)

        const result = await manifestSyncManager.runDue(signal())

        expect(result).toEqual({ success: true })
        expect(mockFetchManifest).toHaveBeenCalledTimes(1)
        expect(isRequested()).toBe(false)
        expect(await manifestSyncManager.runDue(signal())).toBeNull()
      })

      it('uses up the request with a sync the poll runs itself, so nothing is left for later', async () => {
        manifestSyncManager.request()

        await manifestSyncManager.sync(signal())

        expect(mockFetchManifest).toHaveBeenCalledTimes(1)
        expect(await manifestSyncManager.runDue(signal())).toBeNull()
      })

      describe('with an item only a forced sync fetches', () => {
        beforeEach(() => {
          mockReadManualRecoveryEntries.mockResolvedValue([{ itemId: 'item-1', serverVersion: 2 }])
          mockFetchManifest.mockResolvedValue({ manifest: [{ itemId: 'item-1', version: 2 }] })
          mockFetchSnapshotsByIds.mockResolvedValue({ items: [] })
        })

        it('isn\'t fetched by a sync the poll runs with nothing requested', async () => {
          await manifestSyncManager.sync(signal())

          expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
        })

        it('is fetched by a sync the poll runs itself once a forced one is requested', async () => {
          manifestSyncManager.request({ force: true })

          await manifestSyncManager.sync(signal())

          expect(mockFetchSnapshotsByIds).toHaveBeenCalledTimes(1)
        })

        it('never weakens a request, whichever comes first', async () => {
          manifestSyncManager.request({ force: true })
          manifestSyncManager.request()

          await manifestSyncManager.runDue(signal())

          expect(mockFetchSnapshotsByIds).toHaveBeenCalledTimes(1)
        })

        it('keeps a request forced when its sync throws after an unforced one came in', async () => {
          mockFetchManifest.mockImplementationOnce(async () => {
            manifestSyncManager.request()
            throw new TypeError(FETCH_FAILED)
          })
          manifestSyncManager.request({ force: true })
          await expect(manifestSyncManager.runDue(signal())).rejects.toThrow(FETCH_FAILED)

          await manifestSyncManager.runDue(signal())

          expect(mockFetchSnapshotsByIds).toHaveBeenCalledTimes(1)
        })
      })

      it('keeps a request made while a sync runs for the next one', async () => {
        mockFetchManifest.mockImplementationOnce(async () => {
          manifestSyncManager.request()
          return { manifest: [] }
        })
        manifestSyncManager.request()

        await manifestSyncManager.runDue(signal())
        expect(isRequested()).toBe(true)

        expect(await manifestSyncManager.runDue(signal())).toMatchObject({ success: true })
        expect(isRequested()).toBe(false)
        expect(mockFetchManifest).toHaveBeenCalledTimes(2)
      })

      it('puts the request back when the sync throws', async () => {
        mockFetchManifest.mockRejectedValueOnce(new TypeError(FETCH_FAILED))
        manifestSyncManager.request()

        await expect(manifestSyncManager.runDue(signal())).rejects.toThrow(FETCH_FAILED)

        expect(isRequested()).toBe(true)
      })

      it('puts the request back when the poll is aborted', async () => {
        const controller = new AbortController()
        mockFetchManifest.mockImplementationOnce(async () => {
          controller.abort()
          return { manifest: [] }
        })
        manifestSyncManager.request()

        await expect(manifestSyncManager.runDue(controller.signal)).rejects.toThrow(AbortError)

        expect(isRequested()).toBe(true)
      })

      // Whether catch-up still needs one is the puller's to say
      it('leaves nothing requested when a sync the poll runs itself throws', async () => {
        mockFetchManifest.mockRejectedValueOnce(new TypeError(FETCH_FAILED))

        await expect(manifestSyncManager.sync(signal())).rejects.toThrow(FETCH_FAILED)

        expect(isRequested()).toBe(false)
      })

      it('gives the last result, which a sync that throws leaves alone', async () => {
        expect(manifestSyncManager.lastResult).toBeUndefined()

        const first = await sync(manifestSyncManager)
        expect(manifestSyncManager.lastResult).toBe(first)

        mockFetchManifest.mockRejectedValueOnce(new TypeError(FETCH_FAILED))
        await expect(sync(manifestSyncManager)).rejects.toThrow(FETCH_FAILED)
        expect(manifestSyncManager.lastResult).toBe(first)

        const second = await sync(manifestSyncManager)
        expect(manifestSyncManager.lastResult).toBe(second)
        expect(second).not.toBe(first)
      })
    })

  })

  describe('gating & lifecycle', () => {

    // The poll classifies it, and pauses for sign-in
    it('throws when there is no session to fetch the manifest with', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      mockHasApiAuthToken.mockReturnValue(false)

      await expect(sync(manifestSyncManager)).rejects.toThrow()
      expect(mockFetchManifest).not.toHaveBeenCalled()
    })
  })

  describe('cold start & discovery', () => {
    it('performs cold start: fetches manifest, finds all missing items, fetches snapshots, and hydrates them', async () => {
      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-snap' },
          { itemId: 'item-legacy' },
          { itemId: 'item-deleted' },
        ],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-deleted',
            metadata: { deleted: true },
          },
          {
            item: 'item-snap',
            snapshot: { iv: 'iv-1', cipher: 'cipher-1', kver: '1' },
          },
          {
            item: 'item-legacy',
            cipher: 'legacy-cipher',
            metadata: { iv: 'legacy-iv' },
          },
        ],
      })

      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      const decodeLegacyItem = vi.fn().mockResolvedValue({ type: 'person', name: 'Alice' })
      const manager = createManager({ ...depsObj, decodeLegacyItem } as any)

      const result = await sync(manager)

      expect(mockFetchManifest).toHaveBeenCalledWith({ account: 'acc-123' }, { signal: expect.any(AbortSignal) })
      expect(mockFetchSnapshotsByIds).toHaveBeenCalledWith({
        account: 'acc-123',
        itemIds: ['item-snap', 'item-legacy', 'item-deleted'],
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })

      expect(mockDecryptBytes).toHaveBeenCalledWith({ iv: 'iv-1', cipher: 'cipher-1', kver: '1' }, 'item-snap')
      expect(mockHydrateAutomergeDocumentBinary).toHaveBeenCalledWith('item-snap', new Uint8Array([1, 2, 3]), { knownToExist: false })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-snap'])

      expect(decodeLegacyItem).toHaveBeenCalledWith(
        expect.objectContaining({ item: 'item-legacy', cipher: 'legacy-cipher' }),
        expect.objectContaining({ ensureKey: expect.any(Function) }),
      )
      expect(applyServerDeletesSpy).toHaveBeenCalledWith(['item-deleted'])
      // Decoded legacy items upload a snapshot straight away
      expect(storeItemsSpy).toHaveBeenCalledWith(
        [{ id: 'item-legacy', type: 'person', name: 'Alice' }],
        { markDirty: true },
      )

      expect(mockUpdateLastManifestSyncTime).toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-snap'])
    })

    it('reports legacy rows without a hook as needing migration, and does not count the sync as complete', async () => {
      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-legacy' }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [{ item: 'item-legacy', cipher: 'legacy-cipher', metadata: { iv: 'legacy-iv' } }],
      })
      const onMigrationRequired = vi.fn()
      const onSyncedWithoutFailures = vi.fn()
      const manager = createManager({ ...depsObj, onMigrationRequired, onSyncedWithoutFailures } as any)

      const result = await sync(manager)

      expect(result).toMatchObject({ success: false })
      expect(onMigrationRequired).toHaveBeenCalledTimes(1)
      expect(onSyncedWithoutFailures).not.toHaveBeenCalled()
      expect(storeItemsSpy).not.toHaveBeenCalled()
    })

    it('performs warm path: fetches missing items and outdated known items', async () => {
      mockListItemIds.mockResolvedValue(['item-1' as ItemId, 'item-2' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-1', 100], ['item-2', 100]])
      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-1' },
          { itemId: 'item-2' },
          { itemId: 'item-3' },
        ],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-3',
            snapshot: { iv: 'iv-3', cipher: 'cipher-3' },
          },
        ],
      })

      mockDecryptBytes.mockResolvedValue(new Uint8Array([9, 9]))

      const result = await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).toHaveBeenCalledWith({
        account: 'acc-123',
        itemIds: ['item-3'],
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })
      expect(mockHydrateAutomergeDocumentBinary).toHaveBeenCalledWith('item-3', new Uint8Array([9, 9]), { knownToExist: false })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-3'])
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-3'])
    })

    it('is a no-op when all manifest items are already known and up to date', async () => {
      mockListItemIds.mockResolvedValue(['item-1' as ItemId, 'item-2' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-1', 100], ['item-2', 100]])
      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-1' },
          { itemId: 'item-2' },
        ],
      })

      const result = await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      expect(mockUpdateLastManifestSyncTime).toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
    })

    it('is a no-op when manifest contains an already-synced deleted item not in knownSet', async () => {
      // Deleted items are excluded from active index doc (listItemIds), and kept in its tombstones
      mockListItemIds.mockResolvedValue(['item-active' as ItemId])
      mockListTombstoneIds.mockResolvedValue(['item-deleted' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      // Both active and deleted items have their base version tracked in the item sync state
      depsObj.itemSyncState.trackedItems.mockReturnValue([
        ['item-active', 100],
        ['item-deleted', 100],
      ])
      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-active' },
          { itemId: 'item-deleted' },
        ],
      })

      const result = await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      expect(mockUpdateLastManifestSyncTime).toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
    })

    it('batches missing snapshot fetches in chunks of 50', async () => {
      mockListItemIds.mockResolvedValue([])
      const manifestEntries = Array.from({ length: 120 }, (_, i) => ({
        itemId: `item-${i}`,
      }))
      mockFetchManifest.mockResolvedValue({
        manifest: manifestEntries,
      })

      mockFetchSnapshotsByIds.mockResolvedValue({ items: [] })

      await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).toHaveBeenCalledTimes(3)
      expect(mockFetchSnapshotsByIds).toHaveBeenNthCalledWith(1, {
        account: 'acc-123',
        itemIds: manifestEntries.slice(0, 50).map(e => e.itemId),
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })
      expect(mockFetchSnapshotsByIds).toHaveBeenNthCalledWith(2, {
        account: 'acc-123',
        itemIds: manifestEntries.slice(50, 100).map(e => e.itemId),
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })
      expect(mockFetchSnapshotsByIds).toHaveBeenNthCalledWith(3, {
        account: 'acc-123',
        itemIds: manifestEntries.slice(100, 120).map(e => e.itemId),
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })
    })

    it('throws if fetchManifest fails when known items exist, failing the poll (rule 4)', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      mockFetchManifest.mockRejectedValue(new Error('Network offline'))

      await expect(sync(manifestSyncManager)).rejects.toThrow('Network offline')
    })
  })

  describe('legacy settings migration', () => {
    beforeEach(() => {
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1' }],
      })
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
    })

    it('migrates legacy settings after each manifest sync', async () => {
      await sync(manifestSyncManager)

      expect(migrateLegacySettingsSpy).toHaveBeenCalledTimes(1)
    })

    it('does nothing without a migration hook', async () => {
      const manager = createManager({ ...depsObj, legacy: undefined } as any)

      await expect(sync(manager)).resolves.toMatchObject({ success: true })
    })

    it('treats a failed migration as non-fatal so it retries on the next sync', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      migrateLegacySettingsSpy.mockRejectedValueOnce(new Error('TRPC error'))

      await expect(sync(manifestSyncManager)).resolves.toMatchObject({ success: true })
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Legacy settings migration skipped'),
        expect.any(Error),
      )
      warnSpy.mockRestore()
    })
  })

  describe('onSyncedWithoutFailures', () => {
    it('is called after a sync in which every item hydrated', async () => {
      const onSyncedWithoutFailures = vi.fn()
      const manager = createManager({ ...depsObj, onSyncedWithoutFailures } as any)
      mockFetchManifest.mockResolvedValue({ manifest: [] })
      mockListItemIds.mockResolvedValue([])

      await expect(sync(manager)).resolves.toMatchObject({ success: true })
      expect(onSyncedWithoutFailures).toHaveBeenCalledTimes(1)
    })

    it('is not called when an item failed to hydrate', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const onSyncedWithoutFailures = vi.fn()
      const manager = createManager({ ...depsObj, onSyncedWithoutFailures } as any)
      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1' }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [], deferred: ['item-1'] })

      await sync(manager)

      expect(onSyncedWithoutFailures).not.toHaveBeenCalled()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    })
  })

  describe('lockout prevention on failure', () => {
    it('does NOT update lastManifestSyncTime when a snapshot batch fails to fetch', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-1' },
          { itemId: 'item-2' },
        ],
      })

      // A batch fails with an error that isn't an outage, so it counts against its items
      mockFetchSnapshotsByIds.mockRejectedValue({ message: 'bad input', data: { httpStatus: 400, code: 'BAD_REQUEST' } })

      await sync(manifestSyncManager)

      expect(mockUpdateLastManifestSyncTime).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Some items failed to sync; lastManifestSyncTime not updated')
      )

      consoleSpy.mockRestore()
      warnSpy.mockRestore()
    })

    it('does NOT update lastManifestSyncTime when item hydration throws an error', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-corrupt' }],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-corrupt',
            snapshot: { iv: 'iv-c', cipher: 'c-c' },
          },
        ],
      })

      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2]))
      mockHydrateAutomergeDocumentBinary.mockRejectedValue(new Error('CRDT hydration crashed'))

      const result = await sync(manifestSyncManager)

      expect(mockUpdateLastManifestSyncTime).not.toHaveBeenCalled()
      expect(mockAddItemIds).not.toHaveBeenCalled()
      expect(depsObj.itemSyncState.recordMerged).not.toHaveBeenCalled()
      expect(result).toMatchObject({ success: false })
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Some items failed to sync; lastManifestSyncTime not updated')
      )

      consoleSpy.mockRestore()
      warnSpy.mockRestore()
    })

    it('quarantines un-decryptable items to onDecryptionFailure without recording their version', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const onDecryptionFailure = vi.fn()

      const manager = createManager({
        ...(depsObj as any),
        storeItems: storeItemsSpy,
        onDecryptionFailure,
      })

      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-undecryptable', version: 3 }],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-undecryptable',
            version: 3,
            snapshot: { iv: 'bad-iv', cipher: 'bad-cipher' },
          },
        ],
      })

      // decrypt fails (missing key or corrupted ciphertext)
      mockDecryptBytes.mockResolvedValue(null)

      const result = await sync(manager)

      expect(onDecryptionFailure).toHaveBeenCalledWith(
        'item-undecryptable',
        expect.any(Error),
        3,
      )
      // The version MUST NOT be recorded, which would stop the item being fetched again
      expect(depsObj.itemSyncState.recordMerged).not.toHaveBeenCalled()
      // Hydration failure prevents updating lastManifestSyncTime
      expect(mockUpdateLastManifestSyncTime).not.toHaveBeenCalled()
      expect(result).toMatchObject({ success: false })

      warnSpy.mockRestore()
    })

    it('skips quarantined items without a newer server version during routine sync to prevent endless retry loops', async () => {
      mockListItemIds.mockResolvedValue([])
      mockReadManualRecoveryEntries.mockResolvedValue([
        { id: 'item-quarantined', itemId: 'item-quarantined', reason: 'fail', createdAt: 500, serverVersion: 3 },
      ])
      mockFetchManifest.mockResolvedValue({
        // A server clock far ahead of the quarantine time doesn't matter, only the version does
        manifest: [{ itemId: 'item-quarantined', version: 3 }],
      })

      const result = await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
    })

    it('retries quarantined items when force=true even without newer server timestamps', async () => {
      mockListItemIds.mockResolvedValue([])
      mockReadManualRecoveryEntries.mockResolvedValue([
        { id: 'item-quarantined', itemId: 'item-quarantined', reason: 'fail', createdAt: 500 },
      ])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-quarantined' }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-quarantined',
            snapshot: { iv: 'iv-ok', cipher: 'cipher-ok', kver: '1' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))

      const result = await sync(manifestSyncManager, { force: true })

      expect(mockFetchSnapshotsByIds).toHaveBeenCalledWith({
        account: 'acc-123',
        itemIds: ['item-quarantined'],
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-quarantined'])
    })

    it('retries quarantined items when server has a newer version than the one that failed', async () => {
      mockListItemIds.mockResolvedValue([])
      mockReadManualRecoveryEntries.mockResolvedValue([
        { id: 'item-quarantined', itemId: 'item-quarantined', reason: 'fail', createdAt: 500, serverVersion: 3 },
      ])
      mockFetchManifest.mockResolvedValue({
        // A server clock behind the quarantine time doesn't matter, only the version does
        manifest: [{ itemId: 'item-quarantined', version: 4 }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-quarantined',
            snapshot: { iv: 'iv-ok', cipher: 'cipher-ok', kver: '1' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))

      const result = await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).toHaveBeenCalledWith({
        account: 'acc-123',
        itemIds: ['item-quarantined'],
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-quarantined'])
    })

    it('waits for missing key version before attempting snapshot decryption', async () => {
      mockListItemIds.mockResolvedValue([])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-kver' }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-kver',
            snapshot: { iv: 'iv-1', cipher: 'cipher-1', kver: '2' },
          },
        ],
      })

      mockHasVaultKey.mockImplementation(kver => kver !== '2')
      mockWaitForKeyVersion.mockImplementation(async kver => {
        if (kver === '2') {
          mockHasVaultKey.mockReturnValue(true)
          return true
        }
        return false
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([9, 8, 7]))

      const result = await sync(manifestSyncManager)

      expect(mockWaitForKeyVersion).toHaveBeenCalledWith('2', 3000)
      expect(mockDecryptBytes).toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-kver'])
    })
  })

  describe('manifest diffing', () => {
    // Otherwise the server would refuse uploads over newer snapshots this device is about to merge
    it('makes dirty items due only once it has merged the server\'s snapshots and held what it could not', async () => {
      depsObj.itemSyncState.dirtyCount = 1
      mockListItemIds.mockResolvedValue(['item-1'])
      mockFetchManifest.mockResolvedValue({ manifest: [{ itemId: 'item-2', version: 1 }] })
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [], deferred: ['item-2'] })

      await sync(manifestSyncManager)

      const { requestNow } = depsObj.snapshotSchedule
      const { noteServerVersion } = depsObj.itemSyncState
      expect(requestNow).toHaveBeenCalledExactlyOnceWith()
      expect(noteServerVersion).toHaveBeenCalledExactlyOnceWith('item-2', 1)
      expect(mockFetchSnapshotsByIds).toHaveBeenCalledBefore(requestNow)
      expect(mockFetchSnapshotsByIds).toHaveBeenCalledBefore(noteServerVersion)
      expect(noteServerVersion).toHaveBeenCalledBefore(requestNow)
    })

    // Otherwise every manifest sync of an account at its quota sends one more batch to be refused
    it('leaves a quota deferral in place, so nothing is due until it ends', async () => {
      depsObj.itemSyncState.dirtyCount = 1
      const schedule = new SnapshotSchedule({ state: depsObj.itemSyncState, session: depsObj.session, onDueChanged: vi.fn() })
      depsObj.session.outboundQuota.defer()
      mockFetchManifest.mockResolvedValue({ manifest: [] })

      await sync(createManager({ ...depsObj, snapshotSchedule: schedule } as any))

      expect(schedule.isDue()).toBe(false)
      expect(schedule.nextDueAt).toBeGreaterThan(Date.now())
    })

    it('makes nothing due when no item is dirty, or a later edit\'s snapshot would go up at once', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockFetchManifest.mockResolvedValue({ manifest: [] })

      await sync(manifestSyncManager)

      expect(depsObj.snapshotSchedule.requestNow).not.toHaveBeenCalled()
    })

    it('makes nothing due when the manifest can\'t be fetched', async () => {
      depsObj.itemSyncState.dirtyCount = 1
      mockFetchManifest.mockRejectedValue(new TypeError('Failed to fetch'))

      await expect(sync(manifestSyncManager)).rejects.toThrow('Failed to fetch')

      expect(depsObj.snapshotSchedule.requestNow).not.toHaveBeenCalled()
    })

    it('skips fetching when the server version matches the local base version', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-1', 5000]])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 1 }],
      })

      const result = await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
    })

    it('pulls a known item when the server version is newer, whatever the timestamps', async () => {
      mockListItemIds.mockResolvedValue(['item-1'])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      // The local timestamp is far ahead of the server's, which does not matter
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-1', 1_250_000]])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 2 }],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-1',
            snapshot: { iv: 'iv-1', cipher: 'c-1' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))

      const result = await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).toHaveBeenCalledWith({
        account: 'acc-123',
        itemIds: ['item-1'],
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })
      expect(mockHydrateAutomergeDocumentBinary).toHaveBeenCalledWith('item-1', new Uint8Array([1, 2, 3]), { knownToExist: true })
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-1'])
    })
  })

  describe('snapshots the device already has', () => {
    const localDoc = Automerge.change(Automerge.init<{ name?: string }>(), d => { d.name = 'local' })
    // The mock key provider decrypts a payload to its `cipher`
    const headsPayload = (heads: string[]) => ({
      iv: 'iv',
      cipher: new TextEncoder().encode(JSON.stringify(heads)),
      kver: '1',
    }) as any

    beforeEach(() => {
      depsObj.docStore.findHandle = vi.fn().mockResolvedValue({ doc: () => localDoc })
      depsObj.docStore.readLoadedDoc.mockReturnValue(localDoc)
      manifestSyncManager = createManager(depsObj as any)
      mockListItemIds.mockResolvedValue(['item-1'])
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-1', 100]])
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [] })
    })

    it('raises the base version instead of fetching when the local doc has the snapshot heads', async () => {
      const heads = Automerge.getHeads(localDoc)
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 3, heads: headsPayload(heads) }],
      })

      const result = await sync(manifestSyncManager)

      expect(result).toMatchObject({ success: true })
      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      expect(mockDecryptBytes).toHaveBeenCalledWith(expect.anything(), 'item-1', 'heads')
      expect(depsObj.docStore.flushToStorage).toHaveBeenCalledWith(['item-1'])
      expect(depsObj.docStore.flushToStorage.mock.invocationCallOrder[0])
        .toBeLessThan(depsObj.itemSyncState.recordMerged.mock.invocationCallOrder[0])
      expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledWith([
        { itemId: 'item-1', version: 3, heads, doc: localDoc, isPullConfirmed: false },
      ])
    })

    it('fetches the snapshot when the local doc lacks its heads', async () => {
      const remoteDoc = Automerge.change(Automerge.clone(localDoc), d => { d.name = 'remote' })
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 3, heads: headsPayload(Automerge.getHeads(remoteDoc)) }],
      })

      await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).toHaveBeenCalled()
      expect(depsObj.itemSyncState.recordMerged).not.toHaveBeenCalled()
    })

    it('fetches the snapshot when its heads fail to decrypt', async () => {
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 3, heads: { iv: 'iv', cipher: 'corrupt-cipher', kver: '1' } }],
      })

      await sync(manifestSyncManager)

      expect(mockFetchSnapshotsByIds).toHaveBeenCalled()
    })

    it('fetches the snapshot on a forced sync', async () => {
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-1', version: 3, heads: headsPayload(Automerge.getHeads(localDoc)) }],
      })

      await sync(manifestSyncManager, { force: true })

      expect(depsObj.docStore.findHandle).not.toHaveBeenCalled()
      expect(mockFetchSnapshotsByIds).toHaveBeenCalled()
    })

    describe('with pulled changes no snapshot has confirmed', () => {
      it.each([
        ['waits for the author within the grace', -SYNC_TIMEOUTS.pulledChangesGrace + 60_000, false],
        ['queues an upload past the grace', -SYNC_TIMEOUTS.pulledChangesGrace, true],
        ['queues an upload when a clock that was ahead recorded the pull', 365 * 24 * 60 * 60 * 1000, true],
      ])('%s', async (_, pulledOffset, isQueued) => {
        const base = Automerge.getHeads(localDoc)
        const pulledDoc = Automerge.change(Automerge.clone(localDoc), d => { d.name = 'pulled' })
        depsObj.docStore.findHandle.mockResolvedValue({ doc: () => pulledDoc })
        depsObj.itemSyncState.listBaseVersions.mockReturnValue(new Map([['item-1', 3]]))
        depsObj.itemSyncState.listUnconfirmedPulls.mockReturnValue(new Map([['item-1', Date.now() + pulledOffset]]))
        mockFetchManifest.mockResolvedValue({
          manifest: [{ itemId: 'item-1', version: 3, heads: headsPayload(base) }],
        })

        await sync(manifestSyncManager)

        expect(depsObj.snapshotSchedule.markItemDirty.mock.calls.length > 0).toBe(isQueued)
      })

      it.each([
        ['with a newer snapshot that holds them, in the same call', 1],
        ['on their own, when the snapshot isn\'t newer', 3],
      ])('confirms them %s', async (_, baseVersion) => {
        const heads = Automerge.getHeads(localDoc)
        depsObj.itemSyncState.listBaseVersions.mockReturnValue(new Map([['item-1', baseVersion]]))
        depsObj.itemSyncState.listUnconfirmedPulls.mockReturnValue(new Map([['item-1', Date.now()]]))
        mockFetchManifest.mockResolvedValue({
          manifest: [{ itemId: 'item-1', version: 3, heads: headsPayload(heads) }],
        })

        await sync(manifestSyncManager)

        const isNewer = baseVersion < 3
        expect(depsObj.itemSyncState.recordMerged.mock.calls).toEqual(isNewer
          ? [[[{ itemId: 'item-1', version: 3, heads, doc: localDoc, isPullConfirmed: true }]]]
          : [])
        expect(depsObj.itemSyncState.confirmPulledChanges).toHaveBeenCalledWith(isNewer ? [] : ['item-1'])
      })

      it('forgets the record once the manifest shows the item deleted', async () => {
        depsObj.itemSyncState.listUnconfirmedPulls.mockReturnValue(new Map([['item-1', Date.now()]]))
        mockFetchManifest.mockResolvedValue({
          manifest: [{ itemId: 'item-1', version: 3, isDeleted: true }],
        })

        await sync(manifestSyncManager)

        expect(depsObj.itemSyncState.confirmPulledChanges).toHaveBeenCalledWith(['item-1'])
      })
    })
  })

  describe('level 4 of the migration', () => {
    it('queues headless snapshots from the manifest, then reapplies lost deletes before the push', async () => {
      const level4 = { queueHeadlessSnapshots: vi.fn(), reapplyLostDeletes: vi.fn().mockResolvedValue(undefined) }
      mockListItemIds.mockResolvedValue(['live'])
      mockListTombstoneIds.mockResolvedValue(['tombstoned'])
      const manifest = [{ itemId: 'live', version: 1 }, { itemId: 'tombstoned', version: 1 }]
      mockFetchManifest.mockResolvedValue({ manifest })
      mockFetchSnapshotsByIds.mockResolvedValue({ items: [], deferred: [] })

      await sync(createManager({ ...depsObj, legacy: { level4 } }))

      expect(level4.queueHeadlessSnapshots).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        manifest,
        knownItemIds: ['live'],
        tombstoneItemIds: ['tombstoned'],
        quarantinedMap: new Map(),
      }))
      expect(level4.reapplyLostDeletes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        upstreamIds: ['tombstoned'],
        tombstoneSet: new Set(['tombstoned']),
      }))
      const { markItemDirty } = depsObj.snapshotSchedule
      expect(markItemDirty).toHaveBeenCalledExactlyOnceWith('tombstoned', 0)
      expect(level4.queueHeadlessSnapshots).toHaveBeenCalledBefore(level4.reapplyLostDeletes)
      expect(level4.reapplyLostDeletes).toHaveBeenCalledBefore(markItemDirty)
    })
  })

  describe('Two-Way Manifest Reconciliation (Upstream)', () => {
    it('marks an item dirty, due now, when it is missing entirely from the server manifest', async () => {
      mockListItemIds.mockResolvedValue(['item-local-only' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-local-only', 1000]])
      mockFetchManifest.mockResolvedValue({
        manifest: [],
      })

      const result = await sync(manifestSyncManager)

      expect(depsObj.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-local-only', 0)
      expect(result).toMatchObject({ success: true })
    })

    it('does not mark an item that has no local changes', async () => {
      const serverTime = 500_000

      mockListItemIds.mockResolvedValue(['item-synced' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-synced', serverTime]])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-synced' }],
      })

      const result = await sync(manifestSyncManager)

      expect(depsObj.snapshotSchedule.markItemDirty).not.toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
    })

    it('does not mark item dirty upstream if it is currently being pulled downstream in missingIds', async () => {
      mockListItemIds.mockResolvedValue(['item-pulling' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-pulling', 0]])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-pulling' }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-pulling',
            snapshot: { iv: 'iv', cipher: 'c' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1]))

      await sync(manifestSyncManager)

      expect(depsObj.snapshotSchedule.markItemDirty).not.toHaveBeenCalled()
    })

    it('only records versions for the items it fetched (B5 fix)', async () => {
      mockListItemIds.mockResolvedValue(['item-offline' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      // Existing item in snapshot manager with local edits
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-offline', 5000]])

      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-offline' }, // older on server, so it won't be fetched
          { itemId: 'item-server' },  // missing locally, so it will be fetched
        ],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-server',
            snapshot: { iv: 'iv', cipher: 'c' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))

      await sync(manifestSyncManager)

      // Only item-server's version is recorded, never item-offline's
      expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledTimes(1)
      expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledWith([
        { itemId: 'item-server', version: 1 },
      ])
    })

    it('marks item dirty upstream when hydration merges local edits (hasLocalChanges is true)', async () => {
      mockListItemIds.mockResolvedValue(['item-merged' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-merged', 1000]])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-merged', version: 2 }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-merged',
            snapshot: { iv: 'iv', cipher: 'c' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      mockHydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: true,
        incomingHeads: ['remote-head-1'],
      })

      const result = await sync(manifestSyncManager)

      expect(depsObj.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-merged', 0)
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-merged'])
    })

    it('does not mark item dirty and records its version when hydration has no local edits (hasLocalChanges is false)', async () => {
      mockListItemIds.mockResolvedValue(['item-clean' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-clean', 1000]])
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-clean', version: 2 }],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-clean',
            version: 2,
            snapshot: { iv: 'iv', cipher: 'c' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      mockHydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: false,
        incomingHeads: ['remote-head-1'],
      })

      const result = await sync(manifestSyncManager)

      expect(depsObj.snapshotSchedule.markItemDirty).not.toHaveBeenCalled()
      expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledWith([
        { itemId: 'item-clean', version: 2, heads: ['remote-head-1'] },
      ])
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-clean'])
    })

    it('on initial login, skips snapshot downloads for tombstoned items and records their versions', async () => {
      // Fresh client: no local items, no timestamps
      mockListItemIds.mockResolvedValue([])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([])

      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-active-1', version: 1 },
          { itemId: 'item-tombstone-1', version: 1, isDeleted: true },
          { itemId: 'item-tombstone-2', version: 1, isDeleted: true },
        ],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-active-1',
            snapshot: { iv: 'iv-act', cipher: 'c-act' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      mockHydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: false,
        incomingHeads: ['head-1'],
      })

      const result = await sync(manifestSyncManager)

      // CRITICAL: fetchSnapshotsByIds must ONLY be called for active items, NEVER for tombstoned items
      expect(mockFetchSnapshotsByIds).toHaveBeenCalledWith({
        account: 'acc-123',
        itemIds: ['item-active-1'],
        maxResponseChars: MAX_FETCH_RESPONSE_CHARS,
      }, { signal: expect.any(AbortSignal) })

      // Versions for tombstones are recorded so future syncs don't record them again
      expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledWith(
        expect.arrayContaining([
          { itemId: 'item-tombstone-1', version: 1 },
          { itemId: 'item-tombstone-2', version: 1 },
        ])
      )

      expect(storeItemsSpy).not.toHaveBeenCalled()
      expect(result).toMatchObject({ success: true })
      expect(mockAddItemIds).toHaveBeenCalledWith(['item-active-1'])
    })

    it('tombstones local active item when server manifest marks it deleted, without snapshot download or upstream resurrection', async () => {
      // Client has item-local active locally
      mockListItemIds.mockResolvedValue(['item-local' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-local', 1000]])

      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-local', version: 1, isDeleted: true },
        ],
      })

      const result = await sync(manifestSyncManager)

      // Must NOT fetch snapshot payload for deleted item
      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()

      // Must apply the delete locally
      expect(applyServerDeletesSpy).toHaveBeenCalledWith(['item-local'])

      // Must NOT push item-local upstream
      expect(depsObj.snapshotSchedule.markItemDirty).not.toHaveBeenCalled()

      // Must delete from dirtyItems to prevent unintentional resurrection/upload
      expect(depsObj.snapshotSchedule.deleteDirtyItem).toHaveBeenCalledWith('item-local')

      // Must record the server's version
      expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledWith([
        { itemId: 'item-local', version: 1 },
      ])

      expect(result).toMatchObject({ success: true })
    })

    it('records no version for a delete it couldn\'t apply, and doesn\'t count the sync as complete', async () => {
      mockListItemIds.mockResolvedValue(['item-ok', 'item-stuck'])
      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-ok', version: 2, isDeleted: true },
          { itemId: 'item-stuck', version: 3, isDeleted: true },
        ],
      })
      applyServerDeletesSpy.mockResolvedValue(['item-stuck'])

      const result = await sync(manifestSyncManager)

      expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledWith([{ itemId: 'item-ok', version: 2 }])
      expect(result).toMatchObject({ success: false })
      expect(mockUpdateLastManifestSyncTime).not.toHaveBeenCalled()
    })

    it('does NOT fetch or resurrect locally tombstoned items during forced sync when server has older active snapshot (C5 fix)', async () => {
      // Local client has item-deleted in tombstoneIds (not in active itemIds)
      mockListItemIds.mockResolvedValue(['item-active' as ItemId])
      mockListTombstoneIds.mockResolvedValue(['item-deleted' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([
        ['item-active', 100],
        ['item-deleted', 500],
      ])

      // Server manifest has an older active snapshot for item-deleted (isDeleted is undefined)
      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-active' },
          { itemId: 'item-deleted' },
        ],
      })

      await sync(manifestSyncManager, { force: true })

      // Must NOT fetch snapshot payload for tombstoned item
      expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      // Must NOT add tombstoned item to active items
      expect(mockAddItemIds).not.toHaveBeenCalled()
      expect(mockAddItemIds).not.toHaveBeenCalled()
      // Local tombstone is newer than server active snapshot, so must push tombstone upstream
      expect(depsObj.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-deleted', 0)
    })

    it('fetches an item with a base version but no index entry, and a merge keeps a local deletion', async () => {
      // Only the index's tombstones say an item was deleted; a base version alone says nothing
      mockListItemIds.mockResolvedValue(['item-active' as ItemId])
      mockListTombstoneIds.mockResolvedValue([])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([
        ['item-active', 100],
        ['item-unindexed', 500],
      ])

      mockFetchManifest.mockResolvedValue({
        manifest: [
          { itemId: 'item-active' },
          { itemId: 'item-unindexed' },
        ],
      })
      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [{ item: 'item-unindexed', snapshot: { iv: 'iv', cipher: 'c' } }],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      // The local doc was deleted, and the merge keeps it deleted (sync rule 2)
      mockHydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: true,
        incomingHeads: ['head-1'],
        isDeleted: true,
      })

      await sync(manifestSyncManager, { force: true })

      expect(mockFetchSnapshotsByIds).toHaveBeenCalledWith(
        expect.objectContaining({ itemIds: ['item-unindexed'] }),
        expect.anything(),
      )
      expect(mockAddItemIds).not.toHaveBeenCalled()
      expect(mockAddItemIds).not.toHaveBeenCalled()
      expect(mockRemoveItemIds).toHaveBeenCalledWith(['item-unindexed'])
    })

    it('does NOT add fetched snapshot to hydratedIds or active index if resulting document is deleted (C5 fix)', async () => {
      mockListItemIds.mockResolvedValue([])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([])

      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-merged-deleted' }],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-merged-deleted',
            snapshot: { iv: 'iv', cipher: 'c' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      mockHydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: true,
        incomingHeads: ['head-1'],
        isDeleted: true,
      })

      await sync(manifestSyncManager)

      expect(mockAddItemIds).not.toHaveBeenCalled()
      expect(mockRemoveItemIds).toHaveBeenCalledWith(['item-merged-deleted'])
      expect(depsObj.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-merged-deleted', 0)
      expect(mockAddItemIds).not.toHaveBeenCalled()
    })

    it('does NOT overwrite local tombstone when fetched legacy cipher snapshot is not deleted (C5 fix)', async () => {
      mockListItemIds.mockResolvedValue([])
      mockListTombstoneIds.mockResolvedValue(['item-legacy-tombstone' as ItemId])
      mockGetLastManifestSyncTime.mockResolvedValue(0)
      depsObj.itemSyncState.trackedItems.mockReturnValue([['item-legacy-tombstone', 1000]])

      // Suppose item was fetched in batch
      mockFetchManifest.mockResolvedValue({
        manifest: [{ itemId: 'item-legacy-tombstone' }],
      })

      mockFetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-legacy-tombstone',
            cipher: 'cipher-text',
            metadata: { iv: 'iv-text' },
          },
        ],
      })
      const decodeLegacyItem = vi.fn().mockResolvedValue({ id: 'item-legacy-tombstone', name: 'Zombie' })
      const manager = createManager({ ...depsObj, decodeLegacyItem } as any)

      // Force item into missingIds by testing hydration directly or when pulled
      // In normal flow, tombstoneSet skips download. But if download happens:
      // We test that the legacy decoding branch guards against resurrecting item-legacy-tombstone
      // We can verify this by checking that storeItems is never called with the non-deleted zombie item
      await sync(manager)

      expect(storeItemsSpy).not.toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: 'item-legacy-tombstone' })]),
        expect.anything()
      )
      expect(mockAddItemIds).not.toHaveBeenCalled()
    })
  })

  describe('discrete steps unit tests', () => {
    describe('pushLocalUpdates', () => {
      it('stores local tombstones, records versions, and marks upstream dirty when passed SyncDeltas', async () => {
        await manifestSyncManager['pushLocalUpdates']({
          missingIds: [],
          upstreamIds: ['item-up-1' as ItemId, 'item-up-2' as ItemId],
          serverDeletedIds: ['item-tomb-1' as ItemId],
          deletedVersionUpdates: [['item-tomb-1' as ItemId, 3]],
          deletedQuarantinedIds: [],
          tombstoneSet: new Set(),
        })

        expect(applyServerDeletesSpy).toHaveBeenCalledWith(['item-tomb-1'])
        expect(depsObj.snapshotSchedule.deleteDirtyItem).toHaveBeenCalledWith('item-tomb-1')
        expect(depsObj.itemSyncState.recordMerged).toHaveBeenCalledWith([
          { itemId: 'item-tomb-1', version: 3 },
        ])
        expect(depsObj.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-up-1', 0)
        expect(depsObj.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-up-2', 0)
      })

      it('calls deleteDirtyItem on server-deleted items even if applying the deletes throws', async () => {
        applyServerDeletesSpy.mockRejectedValueOnce(new Error('Storage failure'))

        await expect(
          manifestSyncManager['pushLocalUpdates']({
            missingIds: [],
            upstreamIds: [],
            serverDeletedIds: ['item-fail-1' as ItemId],
            deletedVersionUpdates: [['item-fail-1' as ItemId, 3]],
            deletedQuarantinedIds: [],
            tombstoneSet: new Set(),
          }),
        ).rejects.toThrow('Storage failure')

        expect(depsObj.snapshotSchedule.deleteDirtyItem).toHaveBeenCalledWith('item-fail-1')
      })

    })

    describe('cancellation and shutdown', () => {
      it('returns early when pre-aborted signal is provided', async () => {
        const controller = new AbortController()
        controller.abort()

        await expect(sync(manifestSyncManager, { force: true }, controller.signal)).rejects.toThrow()

        expect(mockFetchManifest).not.toHaveBeenCalled()
      })

      it('aborts in-flight manifest fetch when aborted externally', async () => {
        const controller = new AbortController()
        mockFetchManifest.mockImplementation(async (_input: any, options?: { signal?: AbortSignal }) => {
          return new Promise((resolve, reject) => {
            if (options?.signal) {
              options.signal.addEventListener('abort', () => {
                const err = new Error('Aborted')
                err.name = 'AbortError'
                reject(err)
              })
            }
          })
        })

        const syncPromise = sync(manifestSyncManager, { force: true }, controller.signal)
        await vi.waitFor(() => expect(mockFetchManifest).toHaveBeenCalled())
        controller.abort()

        await expect(syncPromise).rejects.toThrow()
      })

      it('stops before fetching snapshots when the poll is aborted after the manifest arrives', async () => {
        const controller = new AbortController()
        mockFetchManifest.mockImplementation(async () => {
          controller.abort()
          return {
            manifest: [{ itemId: 'item-remote-1' }],
          }
        })

        await expect(sync(manifestSyncManager, { force: true }, controller.signal)).rejects.toThrow()
        expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      })

      it('stops before fetching snapshots when the session shuts down during the manifest fetch', async () => {
        mockFetchManifest.mockImplementation(async () => {
          depsObj.session.markShutdown()
          return {
            manifest: [{ itemId: 'item-remote-1' }],
          }
        })

        await expect(sync(manifestSyncManager, { force: true })).rejects.toThrow()
        expect(mockFetchSnapshotsByIds).not.toHaveBeenCalled()
      })
    })
  })
})

