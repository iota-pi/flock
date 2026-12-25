import { SyncWorkerContext } from './SyncWorkerContext'
import { SyncApiClient } from './SyncApiClient'
import { INBOUND_MESSAGE_RESOLVABLE_KINDS } from './RecoveryManager'
import { ClientEventHub } from './SyncEventHub'
import { createMockKeyProvider } from './__test__/testUtils'
import { spyOnExports } from '../../test/moduleMocks'
import type { ItemId } from '@vault/shared'
import type { DocumentId } from '@automerge/automerge-repo/slim'
import { clearSyncMetadataStorage } from '../shared/syncMetadataStorage'
import { MigrationRequiredError } from './DataVersionTracker'
import { AbortError } from '../utils/abort'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import * as syncResetModule from './syncReset'
import { LocalCipher, LocalKeyUnavailableError } from './localEncryption/LocalCipher'
import { toDocumentIdFromItemId } from './utils/automerge'
import { DSK_KEY } from './localEncryption/openLocalStorage'
import { IDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb'
import { VaultIndexedDBStorageAdapter } from './VaultIndexedDBStorageAdapter'
import { getAutomergeDBName, getSealedAutomergeDBName } from '../shared/localDatabaseNames'
import type { ChangeOutboxDeps } from './ChangeOutbox'
import type { ItemReconcilerDeps } from './ItemReconciler'
import type { SyncLogPullerDeps } from './SyncLogPuller'
import type { SyncOrchestratorDeps } from './SyncOrchestrator'
import type { SyncPollerDeps } from './SyncPoller'
import type { ItemRecoveryServiceDeps } from './ItemRecoveryService'
import type { ManifestHydratorDeps } from './ManifestHydrator'
import type { Level4MigrationDeps } from './Level4Migration'
import type { ManifestSyncManagerDeps } from './ManifestSyncManager'
import type { AccountSettingsDeps } from './AccountSettings'
import { DEFAULT_SYNC_DOMAIN, type LegacyHooks, type LegacySettingsSource } from './domain'
import { Keyring } from '../keys/Keyring'
import { generateVaultKey } from '../keys/crypto'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'
import * as syncMetadataStorageModule from '../shared/syncMetadataStorage'
import * as indexStoreModule from './stores/IndexStore'
import * as syncLogDatabaseModule from './stores/SyncLogDatabase'
import * as docStoreModule from './docStore'
import * as automergeRepoManager from './AutomergeRepoManager'
import * as snapshotScheduleModule from './SnapshotSchedule'
import * as snapshotPusherModule from './SnapshotPusher'
import * as syncOrchestrator from './SyncOrchestrator'
import * as itemOperationsModule from './ItemOperations'
import * as manifestSyncManagerModule from './ManifestSyncManager'
import * as openLocalStorageModule from './localEncryption/openLocalStorage'
import * as dataVersionTrackerModule from './DataVersionTracker'

// ── Internalized store mocks ─────────────────────────────────────────────────

const mockRecoveryEntries = new Map<string, any>()

// Shared by every IndexStore instance, so tests can set it before the context creates its own
const mockHasIndex = vi.fn(async () => false)

const mockPendingCount = vi.fn(async () => 0)

/** What the mocked sync log database holds in a store */
const mockReadRecords = vi.fn(async (_: string): Promise<unknown[]> => [])

// Captured before any test replaces it
const realOpenLocalStorage = openLocalStorageModule.openLocalStorage

const mockOpenLocalStorage = vi.fn(async (_: unknown): Promise<any> => ({
  mode: 'plaintext',
  retired: false,
  storage: { close: vi.fn().mockResolvedValue(undefined) },
}))

// ── Context-owned manager mocks ──────────────────────────────────────────────

// The real RecoveryManager is used (backed by the in-memory store mock above) so that
// event handling can be verified end to end

const mockReadDeviceDataVersion = vi.fn(async () => 0)

/** The cap the context gave its data version tracker */
function readMaxDeviceVersion(ctx: SyncWorkerContext): () => Promise<number> {
  return depsOf<{ maxDeviceVersion: () => Promise<number> }>(ctx.services.dataVersionTracker).maxDeviceVersion
}

/** The dependencies the context gave one of the mocked components */
function depsOf<T>(component: unknown): T {
  return (component as { deps: T }).deps
}

// ─────────────────────────────────────────────────────────────────────────────

beforeEach(() => {
  spyOnExports(manualRecoveryStoreModule, {
    readManualRecoveryEntries: vi.fn(async () => Array.from(mockRecoveryEntries.values())),
    readManualRecoveryCount: vi.fn(async () => mockRecoveryEntries.size),
    removeManualRecoveryEntryByItemId: vi.fn(async (_acc: string, id: string) => { mockRecoveryEntries.delete(id) }),
    removeManualRecoveryEntryIfMatches: vi.fn(async (_acc: string, id: string, kinds: ReadonlySet<string>) => {
      const entry = mockRecoveryEntries.get(id)
      if (!entry || !kinds.has(entry.kind)) return false
      mockRecoveryEntries.delete(id)
      return true
    }),
    upsertManualRecoveryEntry: vi.fn(async (_acc: string, input: any) => {
      const entry = { id: input.itemId, createdAt: Date.now(), ...input }
      mockRecoveryEntries.set(input.itemId, entry)
      return { entry, changed: true }
    }),
  })
  spyOnExports(syncMetadataStorageModule, {
    clearSyncMetadataStorage: vi.fn().mockResolvedValue(undefined),
  })
  spyOnExports(indexStoreModule, {
    IndexStore: class MockIndexStore {
      constructor(readonly accountId: string, readonly options: { cipher?: unknown } = {}) {}
      clear = vi.fn().mockResolvedValue(undefined)
      hasIndex = mockHasIndex
      getIndex = vi.fn().mockResolvedValue(null)
      testStorageAvailable = vi.fn().mockResolvedValue(true)
    },
  })
  spyOnExports(syncLogDatabaseModule, {
    SyncLogDatabase: class MockSyncLogDatabase {
      static countPending = mockPendingCount
      get = vi.fn().mockResolvedValue(undefined)
      getAll = mockReadRecords
      put = vi.fn().mockResolvedValue(undefined)
      update = vi.fn().mockResolvedValue(undefined)
      delete = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
    },
  })
  spyOnExports(docStoreModule, {
    AutomergeDocStore: class MockAutomergeDocStore {
      shutdown = vi.fn().mockResolvedValue(undefined)
      flushToStorage = vi.fn().mockResolvedValue(undefined)
      readItemSnapshot = vi.fn().mockResolvedValue(null)
      hasDataInStorage = vi.fn().mockResolvedValue(true)
      constructor(readonly deps: { isLocallyUnreadable: (documentId: string) => boolean }) {}
    },
    AutomergeIndexManager: class MockAutomergeIndexManager {
      ensureIndexDocument = vi.fn().mockResolvedValue(undefined)
      addItemIds = vi.fn()
      getMetadata = vi.fn().mockResolvedValue({})
      close = vi.fn()
    },
  })
  spyOnExports(automergeRepoManager, {
    AutomergeRepoManager: class MockAutomergeRepoManager {
      repo = {} /* mock Repo */
      storage = { has: vi.fn().mockResolvedValue(false), removeRange: vi.fn().mockResolvedValue(undefined) }
      close = vi.fn().mockResolvedValue(undefined)
    },
  })
  spyOnExports(snapshotScheduleModule, {
    SnapshotSchedule: class MockSnapshotSchedule {
      constructor(readonly deps: unknown) {}
      nextDueAt: number | undefined = undefined
      markItemDirty = vi.fn()
      queueRestored = vi.fn().mockReturnValue(0)
    },
  })
  spyOnExports(snapshotPusherModule, {
    SnapshotPusher: class MockSnapshotPusher {
      constructor(readonly deps: unknown) {}
      shutdown = vi.fn()
      flushPendingSnapshots = vi.fn().mockResolvedValue(undefined)
      pushDue = vi.fn().mockResolvedValue(undefined)
    },
  })
  spyOnExports(syncOrchestrator, {
    SyncOrchestrator: class MockOrchestrator {
      start = vi.fn().mockResolvedValue(undefined)
      shutdown = vi.fn().mockResolvedValue(undefined)
      onOnlineStateChange = vi.fn()
      constructor(readonly deps: SyncOrchestratorDeps) {}
      flush = vi.fn()
      onForeground = vi.fn()
      onActivity = vi.fn()
      onSnapshotDue = vi.fn()
      pollNow = vi.fn().mockResolvedValue(undefined)
      syncManifest = vi.fn().mockResolvedValue({ success: true })
      isAuthPaused = false
    },
  })
  spyOnExports(itemOperationsModule, {
    ItemOperations: class MockItemOperations {
      constructor(public deps: { markDocumentDirty: (id: ItemId) => Promise<void> }) {}
    },
  })
  spyOnExports(manifestSyncManagerModule, {
    ManifestSyncManager: class MockManifestSyncManager {
      constructor(readonly deps: unknown) {}
      runDue = vi.fn().mockResolvedValue(null)
    },
  })
  spyOnExports(openLocalStorageModule, {
    openLocalStorage: mockOpenLocalStorage,
  })
  spyOnExports(dataVersionTrackerModule, {
    readDeviceDataVersion: mockReadDeviceDataVersion,
  })
})

describe('SyncWorkerContext', () => {
  let context: SyncWorkerContext
  let clientEventHub: ClientEventHub

  beforeEach(async () => {
    vi.clearAllMocks()
    mockHasIndex.mockResolvedValue(false)
    clientEventHub = new ClientEventHub()

    context = new SyncWorkerContext({
      accountId: 'test-account',
      keys: createMockKeyProvider(),
      clientEventHub,
      apiClient: new SyncApiClient(),
    })
    await context.initialize()
  })

  it('reports poll results and pull retries to the status manager', () => {
    const pollSpy = vi.spyOn(context.statusManager, 'handlePollResult')
    const degradedSpy = vi.spyOn(context.statusManager, 'setDegradedPull')
    depsOf<SyncOrchestratorDeps>(context.services.orchestrator).onPollResult!('failure')
    depsOf<ItemReconcilerDeps>(context.services.itemReconciler).onHealingChange!(true)
    expect(pollSpy).toHaveBeenCalledWith('failure')
    expect(degradedSpy).toHaveBeenCalledWith(true)
  })

  it('forwards clearLocalData options to the puller and the item records on shutdown without clearing storage directly', async () => {
    const pullerShutdown = vi.spyOn(context.services.puller, 'shutdown')
    const stateShutdown = vi.spyOn(context.services.itemSyncState, 'shutdown')
    await context.shutdown({ clearLocalData: true })

    expect(pullerShutdown).toHaveBeenCalledWith({ clearLocalData: true })
    expect(stateShutdown).toHaveBeenCalledWith({ clearLocalData: true })
    expect(context.services.snapshotPusher.shutdown).toHaveBeenCalled()
    expect(context.services.orchestrator.shutdown).toHaveBeenCalled()
    expect(context.services.docStore.shutdown).toHaveBeenCalled()
    expect(clearSyncMetadataStorage).not.toHaveBeenCalled()
    expect(context.services.indexStore.clear).not.toHaveBeenCalled()
  })

  describe('loading the item records', () => {
    function createContext() {
      return new SyncWorkerContext({
        accountId: 'test-account',
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
      })
    }

    beforeEach(() => {
      mockRecoveryEntries.clear()
      mockReadRecords.mockImplementation(async store => (
        store === 'items'
          ? [{ itemId: 'item-flagged', dirty: true }, { itemId: 'item-quarantined', dirty: true }]
          : []
      ))
    })

    afterEach(() => {
      mockReadRecords.mockReset()
    })

    it('queues every flagged item, quarantined ones too, before polling starts', async () => {
      mockRecoveryEntries.set('item-quarantined', { itemId: 'item-quarantined', kind: 'pullDecryption' })
      const ctx = createContext()
      await ctx.initialize()

      const { queueRestored } = ctx.services.snapshotSchedule
      expect(queueRestored).toHaveBeenCalledExactlyOnceWith(['item-flagged', 'item-quarantined'])
      expect(queueRestored).toHaveBeenCalledBefore(vi.mocked(ctx.services.orchestrator.start))
    })

    it.each([
      { failure: 'read fails', error: new Error('unreadable') },
      { failure: 'transaction is aborted', error: new DOMException('Transaction aborted', 'AbortError') },
    ])("queues every flagged item when the quarantine's $failure", async ({ error }) => {
      vi.mocked(manualRecoveryStoreModule.readManualRecoveryEntries).mockRejectedValue(error)
      const ctx = createContext()
      await ctx.initialize()

      expect(ctx.services.snapshotSchedule.queueRestored)
        .toHaveBeenCalledExactlyOnceWith(['item-flagged', 'item-quarantined'])
    })

    it.each(['items', 'parked'])('fails the start without polling when the %s store cannot be read once', async failing => {
      const read = mockReadRecords.getMockImplementation()!
      let failed = false
      mockReadRecords.mockImplementation(async store => {
        if (store === failing && !failed) {
          failed = true
          throw new Error('read failed')
        }
        return read(store)
      })
      const ctx = createContext()

      await expect(ctx.initialize()).rejects.toThrow('read failed')
      expect(ctx.services.orchestrator.start).not.toHaveBeenCalled()
      expect(ctx.services.syncLogDatabase.close).toHaveBeenCalledTimes(1)

      // As the main thread's retry does
      const retry = createContext()
      await retry.initialize()
      expect(retry.services.orchestrator.start).toHaveBeenCalledTimes(1)
      expect(retry.services.itemSyncState.listFlagged()).toContain('item-flagged')
    })
  })

  it('shuts down cleanly without clearLocalData', async () => {
    const pullerShutdown = vi.spyOn(context.services.puller, 'shutdown')
    const stateShutdown = vi.spyOn(context.services.itemSyncState, 'shutdown')
    await context.shutdown()

    expect(pullerShutdown).toHaveBeenCalledWith(undefined)
    expect(stateShutdown).toHaveBeenCalledWith(undefined)
    expect(context.services.snapshotPusher.shutdown).toHaveBeenCalled()
    expect(clearSyncMetadataStorage).not.toHaveBeenCalled()
    expect(context.services.indexStore.clear).not.toHaveBeenCalled()
  })

  it('marks local edits pending only, leaving them dirty for the acknowledgement of their push', async () => {
    const markSpy = vi.spyOn(context.services.changeOutbox, 'mark')
    const { deps } = context.services.itemOperations as unknown as { deps: { markDocumentDirty: (id: ItemId) => Promise<void> } }
    await deps.markDocumentDirty('edited-item' as ItemId)

    expect(markSpy).toHaveBeenCalledWith('edited-item')
    expect(context.services.snapshotSchedule.markItemDirty).not.toHaveBeenCalled()
  })

  it('lets an edit stand when storage is too full for its mark, leaving the mark to the retry, but fails it otherwise', async () => {
    const { deps } = context.services.itemOperations as unknown as { deps: { markDocumentDirty: (id: ItemId) => Promise<void> } }
    const mark = vi.spyOn(context.services.changeOutbox, 'mark')
      .mockRejectedValueOnce(new DOMException('The disk is full', 'QuotaExceededError'))
      .mockRejectedValueOnce(new Error('The sync log database is closed'))

    await expect(deps.markDocumentDirty('full-disk' as ItemId)).resolves.toBeUndefined()
    await expect(deps.markDocumentDirty('closed' as ItemId)).rejects.toThrow('closed')
    expect(mark).toHaveBeenCalledTimes(2)
  })

  it("asks for restored items' snapshots and marks them pending", async () => {
    const markAll = vi.spyOn(context.services.changeOutbox, 'markAll').mockResolvedValue(undefined)

    await context.markRestored(['restored-1' as ItemId])

    expect(context.services.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('restored-1', 0)
    expect(markAll).toHaveBeenCalledWith(['restored-1'])
  })

  it('marks an item dirty when it records the acknowledgement of its push', () => {
    depsOf<ChangeOutboxDeps>(context.services.changeOutbox).onAcknowledged('pushed-item' as ItemId)

    expect(context.services.snapshotSchedule.markItemDirty).toHaveBeenCalledWith('pushed-item')
  })

  it('marks the session shut down before stopping any component', async () => {
    let shutDownFirst: boolean | undefined
    vi.mocked(context.services.orchestrator.shutdown).mockImplementation(async () => {
      shutDownFirst = context.session.isShutdown
    })
    await context.shutdown()
    expect(shutDownFirst).toBe(true)
  })

  it('tells the orchestrator when the online state changes', () => {
    context.setOnlineState(true)
    expect(context.services.orchestrator.onOnlineStateChange).not.toHaveBeenCalled()

    context.setOnlineState(false)
    expect(context.session.isOnline).toBe(false)
    expect(context.services.orchestrator.onOnlineStateChange).toHaveBeenCalledTimes(1)
  })

  it('uploads snapshots as a phase of the poll, scheduled by the orchestrator', async () => {
    const scheduleDeps = depsOf<snapshotScheduleModule.SnapshotScheduleOptions>(context.services.snapshotSchedule)
    const pusherDeps = depsOf<snapshotPusherModule.SnapshotPusherOptions>(context.services.snapshotPusher)
    const orchestratorDeps = depsOf<SyncOrchestratorDeps>(context.services.orchestrator)
    const pollerDeps = depsOf<SyncPollerDeps>(context.services.poller)

    expect(pollerDeps.snapshots).toBe(context.services.snapshotPusher)
    expect(pusherDeps.schedule).toBe(context.services.snapshotSchedule)

    scheduleDeps.onDueChanged!()
    expect(context.services.orchestrator.onSnapshotDue).toHaveBeenCalledTimes(1)

    await pusherDeps.runPollNow()
    expect(context.services.orchestrator.pollNow).toHaveBeenCalledTimes(1)

    Object.assign(context.services.snapshotSchedule, { nextDueAt: 1234 })
    expect(orchestratorDeps.getSnapshotDueAt!()).toBe(1234)
  })

  it('polls at the hidden rate while hidden, and polls when the user comes back', () => {
    context.setVisibility(false)
    expect(depsOf<SyncOrchestratorDeps>(context.services.orchestrator).getCadence!()).toBe('hidden')
    expect(context.services.orchestrator.onForeground).not.toHaveBeenCalled()

    context.setVisibility(true, true)
    expect(depsOf<SyncOrchestratorDeps>(context.services.orchestrator).getCadence!()).toBe('idle')
    expect(context.services.orchestrator.onForeground).toHaveBeenCalledTimes(1)
  })

  it('polls at the active rate after input here, and tells the orchestrator', () => {
    context.setVisibility(true)
    context.reportActivity()
    expect(depsOf<SyncOrchestratorDeps>(context.services.orchestrator).getCadence!()).toBe('active')
    expect(context.services.orchestrator.onActivity).toHaveBeenCalledTimes(1)
  })

  describe('manual recovery event handling', () => {
    async function createContext() {
      const ctx = new SyncWorkerContext({
        accountId: 'test-account',
        keys: createMockKeyProvider(),
        clientEventHub: new ClientEventHub(),
        apiClient: new SyncApiClient(),
      })
      await ctx.initialize()
      return { ctx, pullDeps: depsOf<SyncLogPullerDeps>(ctx.services.puller) }
    }

    beforeEach(() => {
      mockRecoveryEntries.clear()
    })

    it('resolves pullDecryption quarantines once remote changes are applied', async () => {
      const { ctx, pullDeps } = await createContext()
      const resolveSpy = vi.spyOn(ctx.services.recoveryManager, 'resolveQuarantines').mockResolvedValue(undefined)

      await pullDeps.onRemoteChangesApplied!(['item-1' as ItemId, 'item-2' as ItemId])

      expect(resolveSpy).toHaveBeenCalledWith(['item-1', 'item-2'], INBOUND_MESSAGE_RESOLVABLE_KINDS)
    })
  })

  describe('retrySave', () => {
    it('returns failure if probe testStorageAvailable throws QuotaExceededError', async () => {
      const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
      vi.spyOn(context.services.indexStore, 'testStorageAvailable').mockRejectedValueOnce(quotaErr)

      const result = await context.retrySave()
      expect(result.success).toBe(false)
      expect(result.error).toContain('still exceeded')
    })

    it('saves dirty documents, marks them pending, saves their records, and emits quotaResolved on success', async () => {
      vi.spyOn(context.services.itemSyncState, 'listDirty').mockReturnValue(['item-1' as ItemId, 'item-2' as ItemId])
      const saveDocSpy = vi.spyOn(context.services.docStore, 'flushToStorage').mockResolvedValue(undefined)
      const saveRecordsSpy = vi.spyOn(context.services.itemSyncState, 'save').mockResolvedValue(undefined)
      const emitSpy = vi.spyOn(context.clientEventHub, 'emit')
      const markSpy = vi.spyOn(context.services.changeOutbox, 'markAll')

      const result = await context.retrySave()

      expect(result.success).toBe(true)
      expect(saveDocSpy).toHaveBeenCalledWith(['item-1'])
      expect(saveDocSpy).toHaveBeenCalledWith(['item-2'])
      expect(markSpy).toHaveBeenCalledWith(['item-1', 'item-2'])
      expect(saveRecordsSpy).toHaveBeenCalled()
      expect(emitSpy).toHaveBeenCalledWith({ type: 'quotaResolved' })
    })
  })

  describe('getUnsyncedChanges', () => {
    function stubPending(options: {
      marked?: string[]
      dirty?: string[]
      quarantined?: string[]
      markedAt?: number
    }) {
      const marked = (options.marked ?? []) as ItemId[]
      vi.spyOn(context.services.itemSyncState, 'listPending').mockReturnValue(marked)
      vi.spyOn(context.services.itemSyncState, 'listPendingMarks').mockImplementation(() => new Map(
        marked.map(itemId => [itemId, { tick: 1, createdAt: options.markedAt ?? Date.now() }]),
      ))
      vi.spyOn(context.services.itemSyncState, 'load').mockResolvedValue([])
      vi.spyOn(context.services.itemSyncState, 'listFlagged').mockReturnValue(
        (options.dirty ?? []) as ItemId[],
      )
      vi.spyOn(context.services.recoveryManager, 'listRecoveryItems').mockResolvedValue(
        (options.quarantined ?? []).map(itemId => ({
          id: `entry-${itemId}`,
          itemId: itemId as ItemId,
          reason: 'failed',
          detail: { code: 'unspecified' } as const,
          kind: 'unknown' as const,
          createdAt: 0,
        })),
      )
    }

    it('pushes pending changes before counting them', async () => {
      stubPending({})

      expect(await context.getUnsyncedChanges()).toEqual({ pendingItems: 0, quarantinedItems: 0 })
      expect(context.services.snapshotPusher.flushPendingSnapshots).toHaveBeenCalled()
    })

    it('counts each item with a pending mark or a pending snapshot once, and quarantined items apart', async () => {
      stubPending({
        marked: ['item-1', 'item-2'],
        dirty: ['item-2', 'item-3', 'item-4'],
        quarantined: ['item-4', 'item-5', 'item-5'],
      })

      expect(await context.getUnsyncedChanges()).toEqual({ pendingItems: 3, quarantinedItems: 2 })
    })

    it('leaves pending snapshots out of the count of unpushed changes', async () => {
      stubPending({
        marked: ['item-1', 'item-2'],
        dirty: ['item-2', 'item-3'],
        quarantined: ['item-1'],
      })

      expect(await context.countUnpushedChanges()).toEqual({ pendingItems: 1, quarantinedItems: 1 })
    })

    it('counts the unpushed items that have waited too long, by what holds them up', async () => {
      stubPending({
        marked: ['item-1', 'item-2', 'item-3'],
        quarantined: ['item-3'],
        markedAt: Date.now() - SYNC_TIMEOUTS.stuckPendingAge,
      })

      expect(await context.countUnpushedChanges()).toEqual({
        pendingItems: 2,
        quarantinedItems: 1,
        stuckItems: { unknown: 2 },
      })
    })

    it('still counts when the snapshot push fails', async () => {
      stubPending({ dirty: ['item-1'] })
      vi.spyOn(context.services.snapshotPusher, 'flushPendingSnapshots').mockRejectedValue(new Error('offline'))

      expect(await context.getUnsyncedChanges()).toEqual({ pendingItems: 1, quarantinedItems: 0 })
    })

    it('stops waiting for a snapshot push that does not finish', async () => {
      vi.useFakeTimers()
      try {
        stubPending({ dirty: ['item-1'] })
        vi.spyOn(context.services.snapshotPusher, 'flushPendingSnapshots').mockReturnValue(new Promise(() => {}))

        const result = context.getUnsyncedChanges()
        await vi.advanceTimersByTimeAsync(SYNC_TIMEOUTS.unsyncedChangesFlush)

        expect(await result).toEqual({ pendingItems: 1, quarantinedItems: 0 })
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('saves the item records and flushes the log push when the page is hidden, without forcing snapshots up', () => {
    const { orchestrator, snapshotPusher, itemSyncState } = context.services
    const flushPendingSave = vi.spyOn(itemSyncState, 'flushPendingSave')

    context.onPageHidden()

    expect(flushPendingSave).toHaveBeenCalledTimes(1)
    expect(orchestrator.flush).toHaveBeenCalled()
    expect(snapshotPusher.flushPendingSnapshots).not.toHaveBeenCalled()
  })

  it('wires manifestSyncManager into orchestrator on construction', () => {
    expect((context.services.orchestrator as any).deps.manifestSyncManager).toBe(context.services.manifestSyncManager)
  })

  describe('loading from the server', () => {
    const holdItems = (itemIds: string[]) => {
      Object.assign(context.services.indexManager, { listItemIds: vi.fn().mockResolvedValue(itemIds as ItemId[]) })
    }

    it('polls at session start, leaving manifest syncs to their schedule on a device with items', async () => {
      holdItems(['item-1'])

      await context.bootstrapItems()

      expect(context.services.orchestrator.pollNow).toHaveBeenCalledTimes(1)
      expect(context.services.orchestrator.syncManifest).not.toHaveBeenCalled()
    })

    it('asks for a manifest sync if the device still has no items after that', async () => {
      holdItems([])

      await context.bootstrapItems()

      expect(context.services.orchestrator.syncManifest).toHaveBeenCalledWith('now')
    })

    it('needs no second manifest sync when the poll loaded the items', async () => {
      holdItems([])
      vi.mocked(context.services.orchestrator.pollNow).mockImplementation(async () => {
        holdItems(['item-1'])
        return true
      })

      await context.bootstrapItems()

      expect(context.services.orchestrator.syncManifest).not.toHaveBeenCalled()
    })

    describe('when the manifest could not be fetched at session start', () => {
      beforeEach(() => {
        vi.mocked(context.services.orchestrator.syncManifest).mockResolvedValue(null)
      })

      it('fails so that starting up is retried, on a device with no items', async () => {
        holdItems([])

        await expect(context.bootstrapItems()).rejects.toThrow(/Could not load/)
      })

      it('carries on with the items a device already has', async () => {
        holdItems(['item-1'])

        await expect(context.bootstrapItems()).resolves.toBeUndefined()
      })

      it('leaves an expired session to the sign-in prompt', async () => {
        holdItems([])
        Object.assign(context.services.orchestrator, { isAuthPaused: true })

        await expect(context.bootstrapItems()).resolves.toBeUndefined()
      })
    })

    it('forces a manifest sync for a full resync', async () => {
      expect(await context.fullResync()).toBe(true)

      expect(context.services.orchestrator.syncManifest).toHaveBeenCalledWith('force')
    })
  })

  it('delegates initialize and shutdown to lifecycle manager', async () => {
    const ctx = new SyncWorkerContext({
      accountId: 'test-account-lifecycle',
      keys: createMockKeyProvider(),
      clientEventHub,
      apiClient: new SyncApiClient(),
    })
    const startSpy = vi.spyOn(ctx.lifecycle, 'start')
    const stopSpy = vi.spyOn(ctx.lifecycle, 'stop')

    await ctx.initialize()
    expect(startSpy).toHaveBeenCalledTimes(1)

    await ctx.shutdown({ clearLocalData: true })
    expect(stopSpy).toHaveBeenCalledWith({ clearLocalData: true })
  })

  describe('local encryption', () => {
    function createSealingContext() {
      const localKeys = { activeVersion: '1' } as any
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-sealed',
        keys: createMockKeyProvider(),
        localKeys,
        clientEventHub,
        apiClient: new SyncApiClient(),
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      return { ctx, localKeys }
    }

    it('opens local storage under the local data lock, with the keys', async () => {
      const request = vi.fn(async (_name: string, _options: unknown, callback: () => Promise<unknown>) => callback())
      vi.stubGlobal('navigator', { ...globalThis.navigator, locks: { request } })
      try {
        const { ctx, localKeys } = createSealingContext()

        await ctx.initialize()

        expect(request).toHaveBeenCalledWith(
          'test-vault-local-data-migration-test-account-sealed',
          { mode: 'exclusive' },
          expect.any(Function),
        )
        expect(mockOpenLocalStorage).toHaveBeenCalledWith(expect.objectContaining({
          accountId: 'test-account-sealed',
          keys: localKeys,
        }))
        // Without the legacy hook, plaintext stores are left alone
        expect(mockOpenLocalStorage.mock.lastCall![0]).toMatchObject({ upgrade: undefined })
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('seals the index with the device key when storage is sealed', async () => {
      const cipher = { seal: vi.fn() }
      mockOpenLocalStorage.mockResolvedValueOnce({
        mode: 'sealed', retired: true, cipher, storage: { close: vi.fn() },
      })
      const { ctx } = createSealingContext()

      await ctx.initialize()

      expect((ctx.services.indexStore as any).options.cipher).toBe(cipher)
      expect(ctx.localStorageState).toEqual({ mode: 'sealed', retired: true })
    })

    it('runs the legacy upgrade, which asks the app to stop other tabs before retiring the plaintext stores', async () => {
      const upgradeLocalEncryption = vi.fn(async (context: { onRetiring?: () => void }) => {
        context.onRetiring?.()
        return { retired: false }
      })
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-sealed',
        keys: createMockKeyProvider(),
        localKeys: { activeVersion: '2' } as any,
        clientEventHub,
        apiClient: new SyncApiClient(),
        legacy: { upgradeLocalEncryption },
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      const emitSpy = vi.spyOn(clientEventHub, 'emit')
      await ctx.initialize()
      const options = mockOpenLocalStorage.mock.lastCall![0] as {
        upgrade: (storage: { accountId: string }) => Promise<{ retired: boolean }>
      }

      await expect(options.upgrade({ accountId: 'test-account-sealed' })).resolves.toEqual({ retired: false })

      expect(upgradeLocalEncryption).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'test-account-sealed' }))
      expect(emitSpy).toHaveBeenCalledWith({ type: 'retiringLegacyStores', accountId: 'test-account-sealed' })
    })

    describe('on a sealed device with plaintext stores left, without the legacy upgrade', () => {
      const accountId = 'test-account-leftover'
      const chunkKey = ['doc-1', 'snapshot', 'heads-1']
      const chunk = new Uint8Array([1, 2, 3])

      beforeEach(() => {
        vi.stubGlobal('indexedDB', new IDBFactory())
        vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange)
        mockOpenLocalStorage.mockImplementationOnce(options => realOpenLocalStorage(options as openLocalStorageModule.OpenLocalStorageOptions))
      })

      afterEach(() => {
        vi.unstubAllGlobals()
      })

      it('opens the sealed stores, leaves the plaintext ones alone and records the device as sealed', async () => {
        const keyring = new Keyring()
        keyring.replace(new Map([['2', await generateVaultKey()]]), '2')
        const { wrap } = await LocalCipher.create(keyring, accountId)
        const sealed = new VaultIndexedDBStorageAdapter(getSealedAutomergeDBName(accountId), { version: 1, extraStores: ['meta'] })
        await sealed.addMeta(DSK_KEY, wrap)
        await sealed.close()
        // An old build's tab wrote to the plaintext stores after the device was sealed
        const plaintext = new VaultIndexedDBStorageAdapter(getAutomergeDBName(accountId))
        await plaintext.save(chunkKey, chunk)
        await plaintext.close()
        const ctx = new SyncWorkerContext({
          accountId,
          keys: createMockKeyProvider(),
          localKeys: keyring,
          clientEventHub,
          apiClient: new SyncApiClient(),
          sealedDataVersion: 3,
        })
        vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)

        await ctx.initialize()

        expect(ctx.localStorageState).toEqual({ mode: 'sealed', retired: true })
        await expect(readMaxDeviceVersion(ctx)()).resolves.toBe(Number.POSITIVE_INFINITY)
        const reopened = new VaultIndexedDBStorageAdapter(getAutomergeDBName(accountId))
        try {
          expect(await reopened.load(chunkKey)).toEqual(chunk)
        } finally {
          await reopened.close()
        }
        await ctx.shutdown()
      })
    })

    it('reports local data it cannot open, with the unpushed change count, and does not start', async () => {
      mockOpenLocalStorage.mockRejectedValueOnce(new LocalKeyUnavailableError('2'))
      mockPendingCount.mockResolvedValueOnce(3)
      const { ctx } = createSealingContext()
      const emitSpy = vi.spyOn(clientEventHub, 'emit')

      await expect(ctx.initialize()).rejects.toBeInstanceOf(LocalKeyUnavailableError)

      expect(emitSpy).toHaveBeenCalledWith({ type: 'localDataUnavailable', kver: '2', unpushedChanges: 3 })
      expect(ctx.lifecycle.start).not.toHaveBeenCalled()
      expect(() => ctx.services).toThrow()
    })
  })

  describe('device level while local data is being sealed', () => {
    async function createTrackedContext(local: { mode: string, retired: boolean }) {
      mockOpenLocalStorage.mockResolvedValueOnce({ ...local, storage: { close: vi.fn() } })
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-level',
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
        sealedDataVersion: 3,
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      await ctx.initialize()
      return readMaxDeviceVersion(ctx)
    }

    it.each([
      ['plaintext storage', { mode: 'plaintext', retired: false }, 2],
      ['sealed storage with plaintext stores left', { mode: 'sealed', retired: false }, 2],
      ['sealed storage with the plaintext stores retired', { mode: 'sealed', retired: true }, Number.POSITIVE_INFINITY],
    ])('caps the device level on %s', async (_case, local, expected) => {
      const maxDeviceVersion = await createTrackedContext(local)

      await expect(maxDeviceVersion()).resolves.toBe(expected)
    })
  })

  describe('sync reset', () => {
    let resetSyncState: ReturnType<typeof vi.fn>
    let hasFinishedSyncReset: ReturnType<typeof vi.fn>

    beforeEach(() => {
      resetSyncState = vi.fn().mockResolvedValue(undefined)
      hasFinishedSyncReset = vi.fn().mockResolvedValue(false)
      spyOnExports(syncResetModule, { resetSyncState, hasFinishedSyncReset })
    })

    async function createContext(accountId: string, minDataVersion?: number, legacy: LegacyHooks = {}) {
      mockOpenLocalStorage.mockResolvedValueOnce({ mode: 'sealed', retired: true, storage: { close: vi.fn() } })
      const ctx = new SyncWorkerContext({
        accountId,
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
        minDataVersion,
        sealedDataVersion: 3,
        legacy: { syncResetDataVersion: 4, ...legacy },
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      await ctx.initialize()
      return ctx
    }

    it('runs at start, and caps the device level below its level until it has finished', async () => {
      const ctx = await createContext('test-account-sync-reset')
      const maxDeviceVersion = readMaxDeviceVersion(ctx)

      expect(resetSyncState).toHaveBeenCalledTimes(1)
      expect(resetSyncState).toHaveBeenCalledWith('test-account-sync-reset', expect.any(Function))
      await expect(maxDeviceVersion()).resolves.toBe(3)

      hasFinishedSyncReset.mockResolvedValue(true)
      await expect(maxDeviceVersion()).resolves.toBe(Number.POSITIVE_INFINITY)
    })

    it('caps the device level until the headless snapshots have been uploaded again', async () => {
      hasFinishedSyncReset.mockResolvedValue(true)
      const ctx = await createContext('test-account-headless', undefined, { uploadHeadlessSnapshots: true })
      const hasUploaded = vi.spyOn(ctx.services.level4Migration!, 'hasUploadedHeadlessSnapshots').mockReturnValue(false)
      const maxDeviceVersion = readMaxDeviceVersion(ctx)

      await expect(maxDeviceVersion()).resolves.toBe(3)

      hasUploaded.mockReturnValue(true)
      await expect(maxDeviceVersion()).resolves.toBe(Number.POSITIVE_INFINITY)
    })

    it('neither runs nor caps behind a device gate at its level', async () => {
      const ctx = await createContext('test-account-past-sync-reset', 4)

      expect(resetSyncState).not.toHaveBeenCalled()
      await expect(readMaxDeviceVersion(ctx)()).resolves.toBe(Number.POSITIVE_INFINITY)
      expect(hasFinishedSyncReset).not.toHaveBeenCalled()
    })
  })

  describe('rewrapDeviceKey', () => {
    async function createSealedContext() {
      const keyring = new Keyring()
      keyring.replace(new Map([['1', await generateVaultKey()]]), '1')
      const { cipher, wrap } = await LocalCipher.create(keyring, 'test-account-rewrap')
      const meta = new Map<string, unknown>([[DSK_KEY, wrap]])
      const storage = {
        close: vi.fn(),
        getMeta: vi.fn(async (key: string) => meta.get(key)),
        putMeta: vi.fn(async (key: string, value: unknown) => {
          meta.set(key, value)
        }),
      }
      mockOpenLocalStorage.mockResolvedValueOnce({ mode: 'sealed', retired: true, cipher, storage })
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-rewrap',
        keys: createMockKeyProvider(),
        localKeys: keyring,
        clientEventHub,
        apiClient: new SyncApiClient(),
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      await ctx.initialize()
      return { ctx, keyring, cipher, meta, storage }
    }

    it('wraps the same device key with the newly active data key', async () => {
      const { ctx, keyring, cipher, meta } = await createSealedContext()
      const record = await cipher.seal({ store: 'index' }, new Uint8Array([1, 2, 3]))
      keyring.addKey('2', await generateVaultKey())
      keyring.setActiveVersion('2')

      await ctx.rewrapDeviceKey()

      const rewrapped = meta.get(DSK_KEY) as { kver: string }
      expect(rewrapped.kver).toBe('2')
      const reopened = await LocalCipher.unwrap(rewrapped, keyring, 'test-account-rewrap')
      expect(await reopened.open({ store: 'index' }, record)).toEqual(new Uint8Array([1, 2, 3]))
    })

    it('leaves a wrap that already uses the active key', async () => {
      const { ctx, storage } = await createSealedContext()

      await ctx.rewrapDeviceKey()

      expect(storage.putMeta).not.toHaveBeenCalled()
    })

    it('logs a failure rather than failing the rotation, keeping the old wrap', async () => {
      const { ctx, keyring, storage, meta } = await createSealedContext()
      const wrap = meta.get(DSK_KEY)
      keyring.replace(new Map([['2', await generateVaultKey()]]), '2')
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(ctx.rewrapDeviceKey()).resolves.toBeUndefined()

      expect(storage.putMeta).not.toHaveBeenCalled()
      expect(meta.get(DSK_KEY)).toBe(wrap)
      expect(errorSpy).toHaveBeenCalled()
    })

    it('does nothing on plaintext storage', async () => {
      await expect(context.rewrapDeviceKey()).resolves.toBeUndefined()
    })
  })

  describe('unreadable local documents', () => {
    async function createContextWithOpenFailures() {
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-unreadable',
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      await ctx.initialize()
      const { onOpenFailure } = mockOpenLocalStorage.mock.lastCall![0] as {
        onOpenFailure: (key: string[], error: unknown) => void
      }
      return { ctx, onOpenFailure }
    }

    /** Asks the predicate the context gave its (mocked) doc store */
    function isLocallyUnreadable(ctx: SyncWorkerContext, documentId: DocumentId): boolean {
      return depsOf<{ isLocallyUnreadable: (documentId: DocumentId) => boolean }>(ctx.services.docStore).isLocallyUnreadable(documentId)
    }

    it('quarantines a document once, however many of its chunks fail', async () => {
      const { ctx, onOpenFailure } = await createContextWithOpenFailures()
      const reportSpy = vi.spyOn(ctx.services.recoveryManager, 'reportDecryptionFailure').mockResolvedValue(undefined)
      const error = new Error('bad tag')

      onOpenFailure(['doc-1', 'snapshot', 'heads-1'], error)
      onOpenFailure(['doc-1', 'incremental', 'change-1'], error)

      expect(reportSpy).toHaveBeenCalledTimes(1)
      expect(reportSpy).toHaveBeenCalledWith('doc-1', 'localDecryption', error)
      expect(isLocallyUnreadable(ctx, 'doc-1' as DocumentId)).toBe(true)
      expect(isLocallyUnreadable(ctx, 'doc-2' as DocumentId)).toBe(false)
    })

    it('ignores the storage ID record, which is not a document', async () => {
      const { ctx, onOpenFailure } = await createContextWithOpenFailures()
      const reportSpy = vi.spyOn(ctx.services.recoveryManager, 'reportDecryptionFailure').mockResolvedValue(undefined)

      onOpenFailure(['storage-adapter-id'], new Error('bad tag'))

      expect(reportSpy).not.toHaveBeenCalled()
    })

    it('stops reporting a document unreadable once its local copy is discarded', async () => {
      const { ctx, onOpenFailure } = await createContextWithOpenFailures()
      vi.spyOn(ctx.services.recoveryManager, 'reportDecryptionFailure').mockResolvedValue(undefined)
      const documentId = toDocumentIdFromItemId('item-unreadable' as ItemId)
      onOpenFailure([documentId, 'snapshot', 'heads-1'], new Error('bad tag'))

      depsOf<ItemRecoveryServiceDeps>(ctx.services.itemRecoveryService).onLocalCopyDiscarded(documentId)

      expect(isLocallyUnreadable(ctx, documentId)).toBe(false)
    })
  })

  describe('migrateLocalData', () => {
    function createMigratingContext(migrateLocalData: (accountId: string) => Promise<void>) {
      return new SyncWorkerContext({
        accountId: 'test-account-migrate',
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
        legacy: { migrateLocalData },
      })
    }

    it('runs before any store is read or service started', async () => {
      const calls: string[] = []
      const ctx = createMigratingContext(async accountId => {
        calls.push(`migrate:${accountId}`)
      })
      mockHasIndex.mockImplementation(async () => {
        calls.push('hasIndex')
        return false
      })
      vi.spyOn(ctx.lifecycle, 'start').mockImplementation(async () => {
        calls.push('start')
      })

      await ctx.initialize()

      expect(calls.slice(0, 3)).toEqual(['migrate:test-account-migrate', 'hasIndex', 'start'])
    })

    it('holds the account\'s migration lock while it runs', async () => {
      const request = vi.fn(async (_name: string, _options: unknown, callback: () => Promise<void>) => callback())
      vi.stubGlobal('navigator', { ...globalThis.navigator, locks: { request } })
      try {
        const migrate = vi.fn().mockResolvedValue(undefined)
        const ctx = createMigratingContext(migrate)
        vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)

        await ctx.initialize()

        expect(request).toHaveBeenCalledWith(
          'test-vault-local-data-migration-test-account-migrate',
          { mode: 'exclusive' },
          expect.any(Function),
        )
        expect(migrate).toHaveBeenCalledTimes(1)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('opens local storage after migrating, under the same lock acquisition', async () => {
      const calls: string[] = []
      const request = vi.fn(async (_name: string, _options: unknown, callback: () => Promise<unknown>) => {
        calls.push('lock')
        const result = await callback()
        calls.push('unlock')
        return result
      })
      vi.stubGlobal('navigator', { ...globalThis.navigator, locks: { request } })
      mockOpenLocalStorage.mockImplementationOnce(async () => {
        calls.push('open')
        return { mode: 'plaintext', retired: false, storage: { close: vi.fn().mockResolvedValue(undefined) } }
      })
      try {
        const ctx = createMigratingContext(async () => {
          calls.push('migrate')
        })
        vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)

        await ctx.initialize()

        expect(request).toHaveBeenCalledTimes(1)
        expect(calls).toEqual(['lock', 'migrate', 'open', 'unlock'])
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('creates no Repo when shut down while waiting for the lock', async () => {
      let releaseLock!: () => void
      const lockWait = new Promise<void>(resolve => {
        releaseLock = resolve
      })
      const request = vi.fn(async (_name: string, _options: unknown, callback: () => Promise<unknown>) => {
        await lockWait
        return callback()
      })
      const close = vi.fn().mockResolvedValue(undefined)
      mockOpenLocalStorage.mockResolvedValueOnce({ mode: 'plaintext', retired: false, storage: { close } })
      vi.stubGlobal('navigator', { ...globalThis.navigator, locks: { request } })
      try {
        const ctx = createMigratingContext(vi.fn().mockResolvedValue(undefined))
        const startSpy = vi.spyOn(ctx.lifecycle, 'start')

        const initializing = ctx.initialize()
        await ctx.shutdown()
        releaseLock()

        await expect(initializing).rejects.toThrow(AbortError)
        expect(() => ctx.services).toThrow()
        expect(close).toHaveBeenCalledTimes(1)
        expect(startSpy).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('fails initialization without starting when it throws', async () => {
      const ctx = createMigratingContext(vi.fn().mockRejectedValue(new Error('migration failed')))
      const startSpy = vi.spyOn(ctx.lifecycle, 'start')

      await expect(ctx.initialize()).rejects.toThrow('migration failed')
      expect(startSpy).not.toHaveBeenCalled()
    })
  })

  describe('device data version gate', () => {
    function createGatedContext(options: { hasLegacyLocalData?: () => Promise<boolean> } = {}) {
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-gated',
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
        minDataVersion: 1,
        hasLegacyLocalData: options.hasLegacyLocalData,
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      return ctx
    }

    it('refuses to start a device with local data below the minimum level', async () => {
      mockReadDeviceDataVersion.mockResolvedValueOnce(0)
      const emitSpy = vi.spyOn(clientEventHub, 'emit')
      const migrate = vi.fn()
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-gated',
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
        minDataVersion: 1,
        legacy: { migrateLocalData: migrate },
      })
      mockHasIndex.mockResolvedValue(true)
      const startSpy = vi.spyOn(ctx.lifecycle, 'start')

      await expect(ctx.initialize()).rejects.toThrow(MigrationRequiredError)

      expect(emitSpy).toHaveBeenCalledWith({ type: 'migrationRequired', reason: 'device' })
      expect(migrate).not.toHaveBeenCalled()
      expect(startSpy).not.toHaveBeenCalled()
    })

    it('refuses to start a device whose only data is in a legacy layout', async () => {
      mockReadDeviceDataVersion.mockResolvedValueOnce(0)
      const hasLegacyLocalData = vi.fn().mockResolvedValue(true)
      const ctx = createGatedContext({ hasLegacyLocalData })

      await expect(ctx.initialize()).rejects.toThrow(MigrationRequiredError)
      expect(hasLegacyLocalData).toHaveBeenCalledWith('test-account-gated')
    })

    it('starts a device without any data for the account', async () => {
      mockReadDeviceDataVersion.mockResolvedValueOnce(0)
      const ctx = createGatedContext({ hasLegacyLocalData: vi.fn().mockResolvedValue(false) })

      await ctx.initialize()

      expect(ctx.lifecycle.start).toHaveBeenCalledTimes(1)
    })

    it('starts a device at the minimum level', async () => {
      mockReadDeviceDataVersion.mockResolvedValueOnce(1)
      const ctx = createGatedContext()
      mockHasIndex.mockResolvedValue(true)

      await ctx.initialize()

      expect(ctx.lifecycle.start).toHaveBeenCalledTimes(1)
    })

    it('does not check the level without a minimum', async () => {
      const ctx = new SyncWorkerContext({
        accountId: 'test-account-ungated',
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
      })
      await ctx.initialize()
      expect(mockReadDeviceDataVersion).not.toHaveBeenCalled()
    })
  })

  describe('legacy hooks', () => {
    const legacySettings: LegacySettingsSource = {
      load: vi.fn().mockResolvedValue(null),
      clear: vi.fn().mockResolvedValue(undefined),
    }

    async function createContext(accountId: string, legacy?: LegacyHooks) {
      const ctx = new SyncWorkerContext({
        accountId,
        keys: createMockKeyProvider(),
        clientEventHub,
        apiClient: new SyncApiClient(),
        domain: { ...DEFAULT_SYNC_DOMAIN, syncedMetadataKeys: ['prayerGoal'], dataVersion: 4 },
        legacy,
      })
      vi.spyOn(ctx.lifecycle, 'start').mockResolvedValue(undefined)
      await ctx.initialize()
      return ctx
    }

    it('passes none of them without legacy hooks', async () => {
      const ctx = await createContext('test-account-no-legacy')

      expect(depsOf<ManifestHydratorDeps>(ctx.services.manifestHydrator).decodeLegacyItem).toBeUndefined()
      expect(depsOf<AccountSettingsDeps>(ctx.services.accountSettings).legacySettings).toBeUndefined()
      expect(depsOf<ManifestSyncManagerDeps>(ctx.services.manifestSyncManager).legacy).toEqual({})
      expect(ctx.services.level4Migration).toBeUndefined()
      expect(readMaxDeviceVersion(ctx)).toBeUndefined()
    })

    it('wires each hook into the component that runs it', async () => {
      const decodeLegacyItem = vi.fn().mockResolvedValue(null)
      const ctx = await createContext('test-account-legacy', {
        decodeLegacyItem,
        legacySettings,
        uploadHeadlessSnapshots: true,
        reapplyLostDeletes: true,
      })
      const manifestSync = depsOf<ManifestSyncManagerDeps>(ctx.services.manifestSyncManager).legacy
      const migrate = vi.spyOn(ctx.services.accountSettings, 'migrateLegacySettings').mockResolvedValue(undefined)

      expect(depsOf<ManifestHydratorDeps>(ctx.services.manifestHydrator).decodeLegacyItem).toBe(decodeLegacyItem)
      expect(depsOf<AccountSettingsDeps>(ctx.services.accountSettings).legacySettings).toBe(legacySettings)
      expect(manifestSync?.level4).toBe(ctx.services.level4Migration)
      expect(depsOf<Level4MigrationDeps>(ctx.services.level4Migration).hooks).toMatchObject({
        uploadHeadlessSnapshots: true,
        reapplyLostDeletes: true,
      })
      await manifestSync?.migrateSettings?.()
      expect(migrate).toHaveBeenCalledTimes(1)
    })

    it('fetches the manifest as every session starts with `fetchManifestEverySession`, even with items', async () => {
      const ctx = await createContext('test-account-legacy-manifest', { fetchManifestEverySession: true })
      Object.assign(ctx.services.indexManager, { listItemIds: vi.fn().mockResolvedValue(['item-1' as ItemId]) })

      await ctx.bootstrapItems()

      expect(ctx.services.orchestrator.syncManifest).toHaveBeenCalledWith('now')
    })

    it('records no device level while synced keys are left in local metadata', async () => {
      const ctx = await createContext('test-account-legacy-settings', { legacySettings })
      const getMetadata = vi.mocked(ctx.services.indexManager.getMetadata)
      const maxDeviceVersion = readMaxDeviceVersion(ctx)

      getMetadata.mockResolvedValue({ prayerGoal: 4, sortCriteria: [] })
      await expect(maxDeviceVersion()).resolves.toBe(0)

      getMetadata.mockResolvedValue({ sortCriteria: [] })
      await expect(maxDeviceVersion()).resolves.toBe(Number.POSITIVE_INFINITY)
    })
  })

  it('registers expected services in lifecycle manager in correct order', async () => {
    const ctx = new SyncWorkerContext({
      accountId: 'test-account-lifecycle',
      keys: createMockKeyProvider(),
      clientEventHub,
      apiClient: new SyncApiClient(),
    })
    const registerSpy = vi.spyOn(ctx.lifecycle, 'register')
    await ctx.initialize()

    const serviceNames = registerSpy.mock.calls.map(([registration]) => registration.name)
    expect(serviceNames).toEqual([
      'ActiveTabLock',
      'SyncLogDatabase',
      'RepoManager',
      'ItemSyncState',
      'StorageRecoveryService',
      'IndexDocument',
      'DocStore',
      'SnapshotPusher',
      'ItemRecords',
      'SyncLogPuller',
      'SyncOrchestrator',
      'SnapshotRewriter',
      'SyncProgressTracker',
    ])
  })

  it('passes poll results to the status manager and the sync progress tracker', () => {
    const onPollResult = vi.spyOn(context.services.syncProgress, 'onPollResult')
    const handlePollResult = vi.spyOn(context.statusManager, 'handlePollResult')

    ;(context.services.orchestrator as any).deps.onPollResult('success')

    expect(handlePollResult).toHaveBeenCalledWith('success')
    expect(onPollResult).toHaveBeenCalledWith('success')
  })

  it('uses the given apiClient', async () => {
    const apiClient = new SyncApiClient()
    const ctx = new SyncWorkerContext({
      accountId: 'test-account-api-client',
      keys: createMockKeyProvider(),
      clientEventHub,
      apiClient,
    })

    expect(ctx.apiClient).toBe(apiClient)
  })
})

