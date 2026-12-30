import type { ItemId } from '@vault/shared'
import { SnapshotPusher, type SnapshotPusherOptions } from './SnapshotPusher'
import { SnapshotSchedule } from './SnapshotSchedule'
import { SyncSessionState } from './SyncSessionState'
import { ItemSyncState } from './ItemSyncState'
import { OversizedItems } from './OversizedItems'
import { RecoveryManager } from './RecoveryManager'
import { passthroughCodec, type DocCodec } from './domain'
import { SnapshotBuilder } from './SnapshotBuilder'
import { SyncApiClient } from './SyncApiClient'
import { setApiAuthToken } from '../keys/runtime'
import { createMockKeyProvider, createMockVault, noLogCoverage, spyOnVaultTrpc, createMemoryItemRecords } from './__test__/testUtils'
import { spyOnExports } from '../../test/moduleMocks'
import type { KeyProvider } from '../keys/Keyring'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'
import * as Automerge from '@automerge/automerge/slim'
import type { AutomergeDocStore } from './docStore'
import * as docStoreModule from './docStore'

/** Never opened, as its functions are mocked */
const recoveryStore = manualRecoveryStoreModule.createManualRecoveryStore('test-account')

const mockPutSnapshots = vi.fn()

const mockUpsertManualRecoveryEntry = vi.fn().mockResolvedValue({ entry: { id: 'mock-entry' }, changed: true })
const mockRemoveManualRecoveryEntryIfMatches = vi.fn().mockResolvedValue(undefined)
const mockReadManualRecoveryEntries = vi.fn().mockResolvedValue([])
const vault = {
  ...createMockVault(),
  encryptBytes: vi.fn().mockResolvedValue({
    iv: 'mock-iv',
    cipher: 'mock-cipher',
    kver: '1',
  }),
}
const keys = createMockKeyProvider(vault)

/** A session's snapshot components, wired as the context wires them */
interface Snapshots {
  session: SyncSessionState
  state: ItemSyncState
  schedule: SnapshotSchedule
  pusher: SnapshotPusher
  /** Loads the item records and runs the startup audit, as the context does at start */
  load: () => Promise<void>
}

const pollControllers = new WeakMap<Snapshots, AbortController>()

/** Runs one poll's snapshot phase, as the orchestrator does, swallowing its failure as a poll would */
async function poll(target: Snapshots): Promise<void> {
  const controller = new AbortController()
  pollControllers.set(target, controller)
  try {
    await target.pusher.pushDue(controller.signal)
  } catch {
    // The poll reports a failure
  }
}

/** Aborts the poll in flight, as the orchestrator does when the connection goes */
function abortPoll(target: Snapshots): void {
  pollControllers.get(target)?.abort()
}

type ItemRecordsDb = ReturnType<typeof createMemoryItemRecords>['db']

type PusherContext = Omit<SnapshotPusherOptions, 'session' | 'schedule' | 'state' | 'oversizedItems' | 'isRefused' | 'builder' | 'runPollNow'> & {
  docStore: Pick<AutomergeDocStore, 'findHandle'>
  keys: KeyProvider
  codec?: DocCodec
}

/** A schedule and pusher with their own session state */
function createSnapshots(
  context: PusherContext,
  db: ItemRecordsDb,
  options: { runPollNow?: (target: Snapshots) => Promise<void> } = {},
): Snapshots {
  const { docStore, keys, codec = passthroughCodec, ...deps } = context
  const session = new SyncSessionState()
  const state = new ItemSyncState({ db, session })
  const schedule = new SnapshotSchedule({ state, session })
  const runPollNow = options.runPollNow ?? poll
  const created: Snapshots = {
    session,
    state,
    schedule,
    pusher: new SnapshotPusher({
      ...deps,
      session,
      schedule,
      state,
      oversizedItems: new OversizedItems(deps),
      isRefused: () => false,
      builder: new SnapshotBuilder(docStore, keys, codec, noLogCoverage),
      runPollNow: () => runPollNow(created),
    }),
    load: async () => {
      state.queueFlagged(await state.load())
    },
  }
  return created
}

/** Marks the session shut down and stops the pusher and then the records, as the context does */
async function shutDown(target: Snapshots, options?: { clearLocalData?: boolean }): Promise<void> {
  target.session.markShutdown()
  target.pusher.shutdown()
  await target.state.shutdown(options)
}

/**
 * The server always lists the stored items in `results`. A mocked response that leaves them out stores
 * the whole batch when it persisted every item and nothing otherwise.
 */
async function withSnapshotResults(input: any, response: any) {
  const resolved = await response
  if (!resolved || resolved.results) {
    return resolved
  }
  const results = resolved.persisted === input.snapshots.length
    ? input.snapshots.map((s: any) => ({ itemId: s.itemId, version: 1 }))
    : []
  return { ...resolved, results }
}

beforeEach(() => {
  spyOnVaultTrpc({
    putSnapshots: (...args: any[]) => withSnapshotResults(args[0], mockPutSnapshots(...args)),
  })
  spyOnExports(manualRecoveryStoreModule, {
    upsertManualRecoveryEntry: (...args: any[]) => mockUpsertManualRecoveryEntry(...args),
    removeManualRecoveryEntryIfMatches: (...args: any[]) => mockRemoveManualRecoveryEntryIfMatches(...args),
    readManualRecoveryEntries: (...args: any[]) => mockReadManualRecoveryEntries(...args),
    readManualRecoveryCount: async () => 0,
  })
  spyOnExports(Automerge, {
    save: vi.fn().mockReturnValue(new Uint8Array([1, 2, 3])),
    getHeads: vi.fn().mockReturnValue(['mock-head']),
  })
  vi.spyOn(docStoreModule, 'normalizeItemSnapshot').mockReturnValue({ type: 'note' } as any)
})

describe('SnapshotPusher in a poll', () => {
  let snapshots: Snapshots
  let mockDocStore: any
  let mockHandle: any
  let mockEventHub: { emit: ReturnType<typeof vi.fn> }
  let context: {
    accountId: string | null
    docStore: any
    pushToLog: any
    storeDocs: any
    onSnapshotStored: any
    conflicts: any
    eventHub: any
    recoveryManager: RecoveryManager
    apiClient: SyncApiClient
    keys: KeyProvider
    hasPendingMarks: () => boolean
  }
  let pendingMarks: boolean
  let records: ReturnType<typeof createMemoryItemRecords>

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    vi.clearAllMocks()
    setApiAuthToken('mock-auth-token')

    mockHandle = {
      doc: vi.fn().mockReturnValue({ id: 'item-1', type: 'note' }),
    }

    mockDocStore = {
      findHandle: vi.fn().mockResolvedValue(mockHandle),
    }

    mockEventHub = {
      emit: vi.fn(),
    }
    pendingMarks = false

    context = {
      accountId: 'test-account',
      docStore: mockDocStore,
      pushToLog: vi.fn().mockResolvedValue(undefined),
      storeDocs: vi.fn().mockResolvedValue(undefined),
      onSnapshotStored: vi.fn(),
      conflicts: { settle: vi.fn().mockResolvedValue([]) },
      eventHub: mockEventHub,
      recoveryManager: new RecoveryManager({ store: recoveryStore, eventHub: mockEventHub as any }),
      apiClient: new SyncApiClient(),
      keys,
      hasPendingMarks: () => pendingMarks,
    }

    records = createMemoryItemRecords()
    snapshots = createSnapshots(context as any, records.db)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('uploads an edited item at a poll once that is requested, and not before', async () => {
    mockPutSnapshots.mockResolvedValue({ success: true, persisted: 1 })
    snapshots.state.markDirty('item-1' as ItemId)

    await poll(snapshots)
    expect(mockPutSnapshots).not.toHaveBeenCalled()

    snapshots.schedule.requestNow()
    await poll(snapshots)
    expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
  })

  it('flushes by running a poll that uploads every dirty item', async () => {
    mockPutSnapshots.mockResolvedValue({ success: true, persisted: 1 })
    snapshots.state.markDirty('item-1' as ItemId)

    await snapshots.pusher.flushPendingSnapshots()

    expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
    expect(snapshots.state.dirtyCount).toBe(0)
  })

  it('leaves items dirty when the flush poll failed', async () => {
    mockPutSnapshots.mockRejectedValue(new TypeError('Failed to fetch'))
    snapshots.state.markDirty('item-1' as ItemId)

    await snapshots.pusher.flushPendingSnapshots()

    expect(snapshots.state.listDirty()).toContain('item-1')
  })

  it("doesn't send a stored snapshot again when clearing its quarantine failed", async () => {
    mockPutSnapshots.mockResolvedValue({ success: true, persisted: 1 })
    const failure = new DOMException('The disk is full', 'QuotaExceededError')
    vi.spyOn(context.recoveryManager, 'resolveQuarantines').mockRejectedValueOnce(failure)
    snapshots.schedule.markItemDirty('item-1' as ItemId)

    await expect(snapshots.pusher.pushDue(new AbortController().signal)).rejects.toBe(failure)
    expect(snapshots.state.dirtyCount).toBe(0)

    // The failure requested another upload, which finds nothing left to send
    expect(snapshots.schedule.isDue()).toBe(true)
    await poll(snapshots)
    expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
  })

  it('does not run a poll to flush when nothing is dirty', async () => {
    const runPollNow = vi.fn().mockResolvedValue(undefined)
    const idle = createSnapshots(context as any, records.db, { runPollNow })

    await idle.pusher.flushPendingSnapshots()
    expect(runPollNow).not.toHaveBeenCalled()
  })

  it('runs a poll to flush when nothing is dirty yet but items have pending marks', async () => {
    pendingMarks = true
    let dueInPoll = false
    const runPollNow = vi.fn(async (target: Snapshots) => {
      // The poll's log push is acknowledged, which marks the item dirty
      target.state.markDirty('item-1' as ItemId)
      dueInPoll = target.schedule.isDue()
    })
    const target = createSnapshots(context as any, records.db, { runPollNow })
    target.session.outboundQuota.defer()

    await target.pusher.flushPendingSnapshots()

    expect(runPollNow).toHaveBeenCalledTimes(1)
    expect(dueInPoll).toBe(true)
    // The page may be closing, so pushes and uploads get one more try past a quota deferral
    expect(target.session.outboundQuota.isDeferred()).toBe(false)
  })

  it("doesn't leave a flush's request due when the poll made nothing dirty", async () => {
    pendingMarks = true
    const runPollNow = vi.fn(poll)
    const target = createSnapshots(context as any, records.db, { runPollNow })

    await target.pusher.flushPendingSnapshots()
    target.state.markDirty('item-1' as ItemId)

    expect(runPollNow).toHaveBeenCalledTimes(1)
    expect(target.schedule.isDue()).toBe(false)
  })

  it('saves pending dirty flags at once when flushed, even offline', async () => {
    snapshots.session.setOnline(false)
    snapshots.state.markDirty('item-1' as ItemId)
    expect(records.db.update).not.toHaveBeenCalled()

    // As the page being hidden does
    await snapshots.pusher.flushPendingSnapshots()
    await vi.advanceTimersByTimeAsync(0)

    expect(records.get('item-1')).toEqual({ itemId: 'item-1', dirty: true })
    expect(mockPutSnapshots).not.toHaveBeenCalled()
  })

  describe('startup audit', () => {
    let fresh: Snapshots

    beforeEach(() => {
      fresh = createSnapshots(context as any, records.db)
    })

    it('reads the item records and restores flagged items to the dirty queue', async () => {
      records.records.set('item-unpushed' as ItemId, { itemId: 'item-unpushed' as ItemId, dirty: true })
      records.records.set('item-clean' as ItemId, { itemId: 'item-clean' as ItemId, baseVersion: 3 })

      await fresh.load()

      expect(fresh.state.listDirty()).toContain('item-unpushed')
      expect(fresh.state.listDirty()).not.toContain('item-clean')
    })

    it('pushes items an earlier session left un-snapshotted', async () => {
      mockPutSnapshots.mockResolvedValue({
        success: true,
        persisted: 1,
        total: 1,
      })
      records.records.set('item-from-earlier' as ItemId, { itemId: 'item-from-earlier' as ItemId, dirty: true })

      await fresh.load()
      // They wait for a manifest sync to request it
      await poll(fresh)
      expect(mockPutSnapshots).not.toHaveBeenCalled()

      fresh.schedule.requestNow()
      await poll(fresh)
      expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
      expect(mockPutSnapshots.mock.calls[0][0].snapshots[0].itemId).toBe('item-from-earlier')
    })

    it('queues nothing if all stored items are clean', async () => {
      records.records.set('item-clean' as ItemId, { itemId: 'item-clean' as ItemId, baseVersion: 4 })

      await fresh.load()

      expect(fresh.state.listDirty()).toHaveLength(0)
    })

    it('does not upload once the session stopped while the audit was in flight', async () => {
      let resolveRecords: (val: any) => void
      const pendingLoad = new Promise(resolve => {
        resolveRecords = resolve
      })
      records.db.getAll.mockReturnValueOnce(pendingLoad as any)

      const load = fresh.load()
      fresh.session.markShutdown()
      resolveRecords!([{ itemId: 'item-unpushed', dirty: true }])
      await load

      expect(fresh.state.listDirty()).toHaveLength(0)
      fresh.schedule.requestNow()
      await poll(fresh)
      expect(mockPutSnapshots).not.toHaveBeenCalled()
    })
  })

  describe('In-flight push cancellation', () => {
    it('aborts the upload in flight with the poll, leaving the item dirty', async () => {
      let capturedSignal: AbortSignal | undefined
      mockPutSnapshots.mockImplementationOnce((_input, options) => {
        capturedSignal = options?.signal
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
      })

      snapshots.state.markDirty('item-1' as ItemId)
      const flush = snapshots.pusher.flushPendingSnapshots()

      await vi.advanceTimersByTimeAsync(0)
      expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
      expect(capturedSignal?.aborted).toBe(false)

      abortPoll(snapshots)

      expect(capturedSignal?.aborted).toBe(true)
      await flush
      expect(snapshots.state.listDirty()).toContain('item-1')
    })

    it('stops cleanly once polling has stopped', async () => {
      snapshots.state.markDirty('item-1' as ItemId)

      await shutDown(snapshots)

      expect(snapshots.state.dirtyCount).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})
