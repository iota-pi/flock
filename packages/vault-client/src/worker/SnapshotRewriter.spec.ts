import { MAX_REWRITE_ATTEMPTS, SnapshotRewriter, type SnapshotRewriterOptions } from './SnapshotRewriter'
import { SnapshotPusher } from './SnapshotPusher'
import { SnapshotSchedule } from './SnapshotSchedule'
import type { ItemSyncState } from './ItemSyncState'
import type { ItemId } from '@vault/shared'
import { RecoveryManager } from './RecoveryManager'
import { ClientEventHub } from './SyncEventHub'
import { passthroughCodec } from './domain'
import { SnapshotBuilder } from './SnapshotBuilder'
import { SyncApiClient } from './SyncApiClient'
import { SyncSessionState } from './SyncSessionState'
import { upsertManualRecoveryEntry } from '../shared/manualRecoveryStore'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { createMockKeyProvider, createMockVault, docLookupFromRepo, noLogCoverage, spyOnVaultTrpc } from './__test__/testUtils'
import { spyOnExports } from '../../test/moduleMocks'
import { setApiAuthToken } from '../keys/runtime'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'
import * as docStoreModule from './docStore'
import * as automergeModule from './utils/automerge'
import * as Automerge from '@automerge/automerge/slim'

const mockPutSnapshots = vi.fn()
const mockListItemIds = vi.fn()
const mockFetchManifest = vi.fn()

const vault = {
  ...createMockVault(),
  encryptBytes: vi.fn().mockResolvedValue({
    iv: 'mock-iv',
    cipher: 'mock-cipher',
    kver: '1',
  }),
}
const keys = createMockKeyProvider(vault)

/** With the empty manifest the mock serves by default, this rewrites every item */
const REWRITE = { belowKeyVersion: '2' }

/** Fills in what the server always returns: a successful batch stores every snapshot, at version 1 */
async function withSnapshotResults(input: any, response: any) {
  const resolved = await response
  if (!resolved) {
    return resolved
  }
  const persisted = resolved.persisted ?? (resolved.success ? input.snapshots.length : 0)
  const results = resolved.results
    ?? (persisted === input.snapshots.length ? input.snapshots.map((s: any) => ({ itemId: s.itemId, version: 1 })) : [])
  return { ...resolved, persisted, results }
}

/** The dirty queue, with a tick for each marking as `ItemSyncState` keeps it */
class DirtyQueue {
  private readonly ticks = new Map<ItemId, number>()
  private lastTick = 0
  readonly flushPendingSave = vi.fn()
  readonly raiseBaseVersion = vi.fn()
  readonly confirmSnapshotOnly = vi.fn()

  markDirty(itemId: ItemId): void {
    this.lastTick += 1
    this.ticks.set(itemId, this.lastTick)
  }

  clearDirty(itemId: ItemId, tick?: number): boolean {
    const current = this.ticks.get(itemId)
    if (current === undefined || (tick !== undefined && current !== tick)) return false
    this.ticks.delete(itemId)
    return true
  }

  getDirtyTick(itemId: ItemId): number | undefined {
    return this.ticks.get(itemId)
  }

  isDirty(itemId: ItemId): boolean {
    return this.ticks.has(itemId)
  }

  get dirtyCount(): number {
    return this.ticks.size
  }

  listDirty(): ItemId[] {
    return Array.from(this.ticks.keys())
  }
}

interface TestDeps extends Omit<SnapshotRewriterOptions, 'accountId' | 'runPollNow' | 'apiClient' | 'schedule' | 'state'> {
  apiClient: SyncApiClient
  schedule: SnapshotSchedule
  state: DirtyQueue
  builder: Pick<SnapshotBuilder, 'build'>
  pushToLog: (itemIds: ItemId[], signal?: AbortSignal) => Promise<void>
  recoveryManager: RecoveryManager
  maxPayloadBytes?: number
  runPollNow?: () => Promise<void>
}

/**
 * A rewriter, and the snapshot pusher whose snapshot phase uploads what it marks. `poll` runs one
 * after another as the orchestrator does, each running the snapshot phase and then the rewrite phase
 * as `SyncPoller.executePoll` does, and `outcomes` records whether each succeeded or threw.
 */
function createRewriter(deps: TestDeps) {
  const outcomes: Array<'success' | 'failure'> = []
  const parts: { rewriter?: SnapshotRewriter; pusher?: SnapshotPusher } = {}
  let lastPoll = Promise.resolve()
  const poll = () => {
    lastPoll = lastPoll.then(async () => {
      const { rewriter, pusher } = parts as Required<typeof parts>
      try {
        rewriter.beforeSnapshotPhase()
        await pusher.pushDue(new AbortController().signal)
        rewriter.runDue()
        outcomes.push('success')
      } catch (error) {
        rewriter.onPollStopped(error)
        outcomes.push('failure')
      }
    })
    return lastPoll
  }
  const rewriter = new SnapshotRewriter({ accountId: 'test-account', runPollNow: poll, ...deps })
  const pusher = new SnapshotPusher({
    accountId: 'test-account',
    session: deps.session,
    schedule: deps.schedule,
    state: deps.state as unknown as ItemSyncState,
    builder: deps.builder,
    pushToLog: deps.pushToLog,
    storeDocs: vi.fn().mockResolvedValue(undefined),
    onSnapshotStored: details => rewriter.onSnapshotStored(details),
    onSnapshotAbandoned: (itemId, reason) => rewriter.onSnapshotAbandoned(itemId, reason),
    recoveryManager: deps.recoveryManager,
    apiClient: deps.apiClient,
    eventHub: new ClientEventHub(),
    maxPayloadBytes: deps.maxPayloadBytes,
    runPollNow: vi.fn().mockResolvedValue(undefined),
    isCaughtUp: () => deps.catchUp.isCaughtUp,
    hasPendingMarks: vi.fn().mockReturnValue(false),
  })
  parts.rewriter = rewriter
  parts.pusher = pusher
  return { rewriter, outcomes, poll }
}

const readyDoc = { isReady: () => true, doc: () => ({ id: 'item-doc', type: 'note' }) }

/** A device that never catches up, whose wait ends only when its signal aborts */
function stalledCatchUp(): { isCaughtUp: boolean; whenCaughtUp: (signal?: AbortSignal) => Promise<void> } {
  return {
    isCaughtUp: false,
    whenCaughtUp: signal => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  }
}

function createDeps(overrides: Partial<TestDeps> = {}): TestDeps {
  const state = new DirtyQueue()
  const session = new SyncSessionState()
  return {
    builder: builderWith(async () => readyDoc),
    indexManager: { listItemIds: () => mockListItemIds() },
    apiClient: new SyncApiClient(),
    recoveryManager: new RecoveryManager({ accountId: 'test-account', eventHub: new ClientEventHub() }),
    session,
    catchUp: { isCaughtUp: true, whenCaughtUp: vi.fn().mockResolvedValue(undefined) },
    pushToLog: vi.fn().mockResolvedValue(undefined),
    state,
    schedule: new SnapshotSchedule({ state: state as unknown as ItemSyncState, session }),
    ...overrides,
  }
}

/** A builder that finds each document through `find`, so a test can make some items fail */
function builderWith(find: (url: string) => Promise<unknown>) {
  return new SnapshotBuilder(docLookupFromRepo({ find }), keys, passthroughCodec, noLogCoverage)
}

/** A builder whose build fails for `badItem`, and works for every other item */
function failingFor(badItem: string) {
  return builderWith(async url => (
    url === `automerge:${badItem}`
      ? { isReady: () => true, doc: () => { throw new Error('Corrupt document') } }
      : readyDoc
  ))
}

beforeEach(() => {
  vi.clearAllMocks()
  setApiAuthToken('mock-token')
  mockFetchManifest.mockReset().mockResolvedValue({ success: true, manifest: [] })
  spyOnVaultTrpc({
    putSnapshots: (...args: any[]) => withSnapshotResults(args[0], mockPutSnapshots(...args)),
    fetchManifest: (...args: any[]) => mockFetchManifest(...args),
  })
  spyOnExports(manualRecoveryStoreModule, {
    upsertManualRecoveryEntry: vi.fn().mockResolvedValue({ entry: { id: 'mock-entry' }, changed: true }),
  })
  spyOnExports(docStoreModule, {
    normalizeItemSnapshot: vi.fn().mockReturnValue({
      type: 'note',
      deleted: false,
    }),
  })
  spyOnExports(automergeModule, {
    toAutomergeUrlFromItemId: vi.fn().mockImplementation((id: string) => `automerge:${id}`),
  })
  spyOnExports(Automerge, {
    save: vi.fn().mockReturnValue(new Uint8Array([1, 2, 3])),
    getHeads: vi.fn().mockReturnValue(['mock-head']),
  })
})

describe('SnapshotRewriter.request', () => {
  let deps: TestDeps
  let rewriter: SnapshotRewriter
  let outcomes: Array<'success' | 'failure'>
  let poll: () => Promise<void>

  beforeEach(() => {
    deps = createDeps()
    ;({ rewriter, outcomes, poll } = createRewriter(deps))
  })

  afterEach(() => {
    rewriter.cancel()
  })

  it('throws an error if there is no session token', async () => {
    setApiAuthToken('')
    await expect(rewriter.request(REWRITE)).rejects.toThrow('No active session token available')
  })

  it('handles an empty item list without a poll', async () => {
    mockListItemIds.mockResolvedValue([])

    const onProgress = vi.fn()
    const result = await rewriter.request({ ...REWRITE, onProgress })

    expect(result).toEqual({ succeeded: [], failed: [] })
    expect(onProgress).toHaveBeenCalledWith(0, 0)
    expect(mockPutSnapshots).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(outcomes).toEqual([]))
  })

  it('marks every item dirty and saves the flags at once, so the poll\'s snapshot phase uploads them', async () => {
    mockListItemIds.mockResolvedValue(['item-1', 'item-2'])
    mockPutSnapshots.mockResolvedValue({ success: true })

    const onProgress = vi.fn()
    const result = await rewriter.request({ ...REWRITE, onProgress })

    expect(result).toEqual({ succeeded: ['item-1', 'item-2'], failed: [] })
    expect(deps.state.flushPendingSave).toHaveBeenCalled()
    expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
    expect(mockPutSnapshots.mock.calls[0][0].snapshots.map((s: any) => s.itemId)).toEqual(['item-1', 'item-2'])
    expect(onProgress).toHaveBeenLastCalledWith(2, 2)
    expect(outcomes).toEqual(['success'])
    expect(rewriter.stage).toBeNull()
    expect(deps.state.dirtyCount).toBe(0)
  })

  it('counts no snapshot built before it marked the item, which may hold the old key', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    mockPutSnapshots.mockResolvedValue({ success: true })
    deps.state.markDirty('item-1' as ItemId)
    const builtBefore = deps.state.getDirtyTick('item-1' as ItemId)!
    const { rewriter: marking, poll: pollLater } = createRewriter({ ...deps, runPollNow: async () => {} })

    const request = marking.request(REWRITE)
    await vi.waitFor(() => expect(marking.stage).toBe('reencrypting'))
    marking.onSnapshotStored({ itemId: 'item-1' as ItemId, heads: undefined, tick: builtBefore })
    marking.runDue()
    expect(deps.state.isDirty('item-1' as ItemId)).toBe(true)

    await pollLater()

    expect(await request).toEqual({ succeeded: ['item-1'], failed: [] })
    expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
  })

  it('counts an item that leaves the queue without a snapshot or a failure, such as a manifest delete', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    const { rewriter: marking } = createRewriter({ ...deps, runPollNow: async () => {} })

    const request = marking.request(REWRITE)
    await vi.waitFor(() => expect(deps.state.isDirty('item-1' as ItemId)).toBe(true))
    deps.schedule.deleteDirtyItem('item-1' as ItemId)
    marking.runDue()

    expect(await request).toEqual({ succeeded: ['item-1'], failed: [] })
  })

  it('fails an item the snapshot phase quarantines, with why, rewriting the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockListItemIds.mockResolvedValue(['item-1', 'item-bad', 'item-2'])
    mockPutSnapshots.mockResolvedValue({ success: true })
    const { rewriter: failing, poll: pollFailing } = createRewriter({ ...deps, builder: failingFor('item-bad') })
    const onProgress = vi.fn()

    const request = failing.request({ ...REWRITE, onProgress })
    // The request's own poll is the first
    await vi.waitFor(() => expect(failing.stage).toBe('reencrypting'))
    for (let i = 1; i < MAX_REWRITE_ATTEMPTS; i += 1) {
      await pollFailing()
    }

    expect(await request).toEqual({
      succeeded: ['item-1', 'item-2'],
      failed: [{ itemId: 'item-bad', error: expect.stringContaining('Corrupt document') }],
    })
    expect(upsertManualRecoveryEntry).toHaveBeenCalledWith('test-account', {
      itemId: 'item-bad',
      kind: 'snapshotFailure',
      detail: { code: 'snapshotFailed', stage: 'build' },
    })
    expect(onProgress).toHaveBeenLastCalledWith(3, 3)
  })

  it('fails an oversized item at the first poll, as the snapshot phase quarantines it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockListItemIds.mockResolvedValue(['item-1'])
    // Each mock snapshot is about 150 bytes
    const { rewriter: small } = createRewriter({ ...deps, maxPayloadBytes: 100 })

    const result = await small.request(REWRITE)

    expect(result).toEqual({
      succeeded: [],
      failed: [{ itemId: 'item-1', error: expect.stringContaining('exceeds the') }],
    })
    expect(mockPutSnapshots).not.toHaveBeenCalled()
  })

  // Nothing is wrong with it, so it stays dirty and a later poll rewrites it, as for any dirty item
  it('fails an item still waiting after its polls without quarantining it, leaving it dirty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockListItemIds.mockResolvedValue(['item-1'])
    const builder = { build: vi.fn().mockResolvedValue({ type: 'deferred' }) }
    const { rewriter: deferring, poll: pollDeferring } = createRewriter({ ...deps, builder })

    const request = deferring.request(REWRITE)
    // The request's own poll is the first
    await vi.waitFor(() => expect(deferring.stage).toBe('reencrypting'))
    for (let i = 1; i < MAX_REWRITE_ATTEMPTS; i += 1) {
      await pollDeferring()
    }

    expect(await request).toEqual({
      succeeded: [],
      failed: [{ itemId: 'item-1', error: expect.stringContaining('still waiting') }],
    })
    expect(upsertManualRecoveryEntry).not.toHaveBeenCalled()
    expect(deps.state.isDirty('item-1' as ItemId)).toBe(true)
    expect(deferring.stage).toBeNull()
  })

  describe('request failures', () => {
    it.each([
      ['a network error', new TypeError('Failed to fetch'), /Re-encryption aborted: network error/],
      ['an HTTP 500', { data: { httpStatus: 500, code: 'INTERNAL_SERVER_ERROR' }, message: 'Internal server error' }, /Re-encryption aborted: server error/],
      ['a 503', { status: 503, message: 'Service Unavailable' }, /Re-encryption aborted: server error/],
    ])('fails the poll on %s, quarantining nothing and leaving the items dirty', async (_name, error, message) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      mockListItemIds.mockResolvedValue(['item-1', 'item-2'])
      mockPutSnapshots.mockRejectedValue(error)

      await expect(rewriter.request(REWRITE)).rejects.toThrow(message)

      expect(upsertManualRecoveryEntry).not.toHaveBeenCalled()
      expect(outcomes).toEqual(['failure'])
      expect(deps.state.listDirty()).toEqual(['item-1', 'item-2'])
      expect(rewriter.stage).toBe('reencrypting')
    })

    it('goes on at the next poll, settling the pass for a later request', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      mockListItemIds.mockResolvedValue(['item-1', 'item-2'])
      mockPutSnapshots.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ success: true })

      await expect(rewriter.request(REWRITE)).rejects.toThrow(/network error/)
      await poll()

      expect(outcomes).toEqual(['failure', 'success'])
      expect(deps.state.dirtyCount).toBe(0)
      expect(rewriter.stage).toBeNull()
    })
  })

  it('stops at once, quarantining nothing, while offline', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    deps.session.setOnline(false)

    await expect(rewriter.request(REWRITE)).rejects.toThrow(/Re-encryption aborted: network error \(offline\)/)

    expect(mockPutSnapshots).not.toHaveBeenCalled()
    expect(deps.state.dirtyCount).toBe(0)
  })

  it('rejects a caller when no poll can run, leaving the items dirty', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    const { rewriter: skipped } = createRewriter({
      ...deps,
      runPollNow: async () => { deps.session.setOnline(false) },
    })

    await expect(skipped.request(REWRITE)).rejects.toThrow('could not run')

    expect(deps.state.isDirty('item-1' as ItemId)).toBe(true)
    skipped.cancel()
  })

  it('rejects its callers when a poll stops before the rewrite phase, leaving the items dirty', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    const pollFailure = new TypeError('Failed to fetch')
    const { rewriter: stopped } = createRewriter({
      ...deps,
      runPollNow: async () => { stopped.onPollStopped(pollFailure) },
    })

    await expect(stopped.request(REWRITE)).rejects.toThrow(/Re-encryption aborted: network error/)

    expect(deps.state.isDirty('item-1' as ItemId)).toBe(true)
    expect(stopped.stage).toBe('reencrypting')
    stopped.cancel()
  })
})

// Over the storage quota the server refuses every upload, but nothing is wrong with pulls, so the
// poll mustn't fail and back off, as it doesn't for the snapshot phase
describe('SnapshotRewriter at the storage quota', () => {
  const quotaError = () => Object.assign(new Error('QUOTA_EXCEEDED'), {
    data: { code: 'TOO_MANY_REQUESTS', httpStatus: 429 },
  })
  const items = ['item-1', 'item-2']

  let deps: TestDeps
  let rewriter: SnapshotRewriter
  let outcomes: Array<'success' | 'failure'>
  let poll: () => Promise<void>

  beforeEach(() => {
    vi.setSystemTime(1000)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockListItemIds.mockResolvedValue(items)
    deps = createDeps()
    ;({ rewriter, outcomes, poll } = createRewriter(deps))
  })

  afterEach(() => {
    rewriter.cancel()
    vi.useRealTimers()
  })

  it('rejects its callers with the quota, leaving the items dirty, without failing the poll', async () => {
    mockPutSnapshots.mockRejectedValue(quotaError())

    await expect(rewriter.request(REWRITE)).rejects.toThrow(/its quotas/)

    expect(outcomes).toEqual(['success'])
    expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
    expect(upsertManualRecoveryEntry).not.toHaveBeenCalled()
    expect(deps.state.listDirty()).toEqual(items)
    expect(rewriter.stage).toBe('reencrypting')
    expect(deps.session.outboundQuota.isDeferred()).toBe(true)
  })

  it('waits out the quota delay without counting its polls, then goes on', async () => {
    mockPutSnapshots.mockRejectedValueOnce(quotaError()).mockResolvedValue({ success: true })
    await expect(rewriter.request(REWRITE)).rejects.toThrow(/its quotas/)

    for (let i = 0; i < MAX_REWRITE_ATTEMPTS; i += 1) {
      await poll()
    }
    expect(mockPutSnapshots).toHaveBeenCalledTimes(1)
    expect(rewriter.stage).toBe('reencrypting')

    vi.setSystemTime(1000 + SYNC_TIMEOUTS.outboundQuotaRetry)
    await poll()

    expect(mockPutSnapshots).toHaveBeenCalledTimes(2)
    expect(deps.state.dirtyCount).toBe(0)
    expect(rewriter.stage).toBeNull()
  })

  it('tries again at once for a new request, as storage may have freed up', async () => {
    mockPutSnapshots.mockRejectedValueOnce(quotaError()).mockResolvedValue({ success: true })
    await expect(rewriter.request(REWRITE)).rejects.toThrow(/its quotas/)

    const result = await rewriter.request(REWRITE)

    expect(result.succeeded).toEqual(items)
    expect(deps.session.outboundQuota.isDeferred()).toBe(false)
  })
})

describe('SnapshotRewriter.request below a key version', () => {
  const heads = (kver?: string) => ({ iv: 'iv', cipher: 'cipher', ...(kver ? { kver } : {}) })
  const serveManifest = (manifest: unknown[]) => mockFetchManifest.mockResolvedValue({ success: true, manifest })
  const uploaded = () => mockPutSnapshots.mock.calls.map(([input]) => input.snapshots.map((s: any) => s.itemId))

  let deps: TestDeps

  beforeEach(() => {
    mockPutSnapshots.mockResolvedValue({ success: true })
    deps = createDeps()
  })

  it('rewrites only items whose heads are under an older key, comparing versions as numbers', async () => {
    mockListItemIds.mockResolvedValue(['old', 'current', 'newer', 'no-kver'])
    serveManifest([
      { itemId: 'old', version: 1, heads: heads('9') },
      { itemId: 'current', version: 1, heads: heads('10') },
      { itemId: 'newer', version: 1, heads: heads('11') },
      { itemId: 'no-kver', version: 1, heads: heads() },
    ])
    const onProgress = vi.fn()

    const result = await createRewriter(deps).rewriter.request({ belowKeyVersion: '10', onProgress })

    expect(mockFetchManifest.mock.calls[0][0]).toEqual({ account: 'test-account' })
    expect(result).toEqual({ succeeded: ['old', 'no-kver'], failed: [] })
    expect(uploaded()).toEqual([['old', 'no-kver']])
    expect(onProgress).toHaveBeenLastCalledWith(2, 2)
  })

  it("rewrites items whose key it can't tell, but not ones the server has deleted", async () => {
    mockListItemIds.mockResolvedValue(['headless', 'missing', 'deleted'])
    serveManifest([{ itemId: 'headless', version: 1 }, { itemId: 'deleted', version: 2, isDeleted: true }])

    const result = await createRewriter(deps).rewriter.request({ belowKeyVersion: '3' })

    expect(result).toEqual({ succeeded: ['headless', 'missing'], failed: [] })
  })

  it('finishes without a poll when nothing is left', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    serveManifest([{ itemId: 'item-1', version: 1, heads: heads('3') }])
    const { rewriter, outcomes } = createRewriter(deps)

    expect(await rewriter.request({ belowKeyVersion: '3' })).toEqual({ succeeded: [], failed: [] })

    expect(outcomes).toEqual([])
    expect(rewriter.stage).toBeNull()
  })

  it('marks nothing when the manifest cannot be fetched', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    mockFetchManifest.mockRejectedValue(new TypeError('Failed to fetch'))
    const { rewriter } = createRewriter(deps)

    await expect(rewriter.request({ belowKeyVersion: '3' })).rejects.toThrow(/Re-encryption aborted: network error/)

    expect(deps.state.dirtyCount).toBe(0)
    expect(rewriter.stage).toBeNull()
  })

  it('marks nothing when cancelled while fetching the manifest', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    let respond!: (response: unknown) => void
    mockFetchManifest.mockReturnValue(new Promise(resolve => { respond = resolve }))
    const { rewriter } = createRewriter(deps)

    const running = rewriter.request({ belowKeyVersion: '3' })
    await vi.waitFor(() => expect(mockFetchManifest).toHaveBeenCalled())
    rewriter.cancel()
    respond({ success: true, manifest: [] })

    await expect(running).rejects.toThrow('Re-encryption cancelled')
    expect(deps.state.dirtyCount).toBe(0)
  })

  it('takes over what a full pass under way has left, though its key is current', async () => {
    mockListItemIds.mockResolvedValue(['item-1', 'item-2'])
    const { rewriter, poll } = createRewriter({ ...deps, runPollNow: async () => {} })

    const full = rewriter.request(REWRITE)
    await vi.waitFor(() => expect(rewriter.stage).toBe('reencrypting'))
    serveManifest([
      { itemId: 'item-1', version: 1, heads: heads('3') },
      { itemId: 'item-2', version: 1, heads: heads('3') },
    ])
    rewriter.onSnapshotStored({
      itemId: 'item-1' as ItemId,
      heads: undefined,
      tick: deps.state.getDirtyTick('item-1' as ItemId)!,
    })
    deps.state.clearDirty('item-1' as ItemId)
    const resumed = rewriter.request({ belowKeyVersion: '3' })
    await vi.waitFor(() => expect(deps.state.flushPendingSave).toHaveBeenCalledTimes(2))
    await poll()

    expect(await resumed).toEqual({ succeeded: ['item-2'], failed: [] })
    expect(await full).toBe(await resumed)
  })
})

describe('SnapshotRewriter.runDue', () => {
  beforeEach(() => {
    mockListItemIds.mockResolvedValue(['item-1'])
    mockPutSnapshots.mockResolvedValue({ success: true })
  })

  it('does nothing with no rewrite under way', () => {
    const { rewriter } = createRewriter(createDeps())

    expect(() => rewriter.runDue()).not.toThrow()
    expect(rewriter.stage).toBeNull()
  })

  it('counts no poll until the device has caught up, as the snapshot phase uploads nothing until then', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const catchUp = { isCaughtUp: true, whenCaughtUp: vi.fn().mockResolvedValue(undefined) }
    const { rewriter, poll } = createRewriter({ ...createDeps({ catchUp }), runPollNow: async () => {} })
    const request = rewriter.request(REWRITE)
    await vi.waitFor(() => expect(rewriter.stage).toBe('reencrypting'))
    catchUp.isCaughtUp = false

    for (let i = 0; i < MAX_REWRITE_ATTEMPTS; i += 1) {
      await poll()
    }
    expect(mockPutSnapshots).not.toHaveBeenCalled()
    expect(rewriter.stage).toBe('reencrypting')

    catchUp.isCaughtUp = true
    await poll()
    expect(await request).toEqual({ succeeded: ['item-1'], failed: [] })
  })
})

describe('SnapshotRewriter waits', () => {
  beforeEach(() => {
    mockListItemIds.mockResolvedValue([])
  })

  it('gives up waiting to catch up after the timeout, reporting the stage', async () => {
    const onStage = vi.fn()
    const { rewriter } = createRewriter(createDeps({ catchUp: stalledCatchUp(), onStage }))

    await expect(rewriter.request({ ...REWRITE, waitTimeoutMs: 10 })).rejects.toMatchObject({
      name: 'ReencryptionWaitError',
      stage: 'waitingForSync',
    })

    expect(onStage.mock.calls.map(([stage]) => stage)).toEqual(['waitingForSync', null])
    expect(rewriter.stage).toBeNull()
  })

  it('waits until the device has caught up, so it never replaces a snapshot it has not merged', async () => {
    mockListItemIds.mockResolvedValue(['item-1'])
    mockPutSnapshots.mockResolvedValue({ success: true })
    let catchUpDone!: () => void
    const catchUp = {
      isCaughtUp: false,
      whenCaughtUp: vi.fn(() => new Promise<void>(resolve => {
        catchUpDone = () => {
          catchUp.isCaughtUp = true
          resolve()
        }
      })),
    }
    const onStage = vi.fn()
    const deps = createDeps({ catchUp, onStage })
    const { rewriter } = createRewriter(deps)

    const running = rewriter.request(REWRITE)
    await vi.waitFor(() => expect(onStage).toHaveBeenCalledWith('waitingForSync'))
    expect(mockListItemIds).not.toHaveBeenCalled()
    expect(deps.state.dirtyCount).toBe(0)
    catchUpDone()

    await expect(running).resolves.toEqual({ succeeded: ['item-1'], failed: [] })
    expect(onStage.mock.calls.map(([stage]) => stage)).toEqual(['waitingForSync', 'reencrypting', null])
  })

  it('stops a waiting request when cancelled', async () => {
    const { rewriter } = createRewriter(createDeps({ catchUp: stalledCatchUp() }))

    const running = rewriter.request(REWRITE)
    await vi.waitFor(() => expect(rewriter.stage).toBe('waitingForSync'))
    rewriter.cancel()

    await expect(running).rejects.toThrow('Re-encryption cancelled')
    expect(rewriter.stage).toBeNull()
  })

  it('lets a request start again after a cancelled one', async () => {
    const catchUp = stalledCatchUp()
    const { rewriter } = createRewriter(createDeps({ catchUp }))
    const first = rewriter.request(REWRITE)
    await vi.waitFor(() => expect(rewriter.stage).toBe('waitingForSync'))
    rewriter.cancel()
    await expect(first).rejects.toThrow()

    catchUp.isCaughtUp = true
    await expect(rewriter.request(REWRITE)).resolves.toEqual({ succeeded: [], failed: [] })
  })

  it('prepares by waiting as a request would, without rewriting anything', async () => {
    const { rewriter } = createRewriter(createDeps({ catchUp: stalledCatchUp() }))

    await expect(rewriter.prepare({ waitTimeoutMs: 10 })).rejects.toMatchObject({ stage: 'waitingForSync' })
    expect(mockListItemIds).not.toHaveBeenCalled()
    expect(rewriter.stage).toBeNull()

    await createRewriter(createDeps()).rewriter.prepare({ waitTimeoutMs: 10 })
  })
})

describe('SnapshotRewriter callers', () => {
  let deps: TestDeps
  let rewriter: SnapshotRewriter

  beforeEach(() => {
    mockListItemIds.mockResolvedValue(['item-1', 'item-2'])
    deps = createDeps()
    ;({ rewriter } = createRewriter(deps))
  })

  afterEach(() => {
    rewriter.cancel()
  })

  it('stops at once, marking nothing, when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('User cancelled'))

    await expect(rewriter.request({ ...REWRITE, signal: controller.signal })).rejects.toThrow('User cancelled')

    expect(mockPutSnapshots).not.toHaveBeenCalled()
    expect(deps.state.dirtyCount).toBe(0)
  })

  it('restarts the pass over every item when a request comes during one, and both callers get its result', async () => {
    let releaseFirst!: () => void
    mockPutSnapshots
      .mockImplementationOnce(() => new Promise(resolve => {
        releaseFirst = () => resolve({ success: true })
      }))
      .mockResolvedValue({ success: true })
    const onProgress1 = vi.fn()
    const onProgress2 = vi.fn()

    const first = rewriter.request({ ...REWRITE, onProgress: onProgress1 })
    await vi.waitFor(() => expect(mockPutSnapshots).toHaveBeenCalledTimes(1))
    const second = rewriter.request({ ...REWRITE, onProgress: onProgress2 })
    await vi.waitFor(() => expect(mockListItemIds).toHaveBeenCalledTimes(2))
    releaseFirst()

    const [result1, result2] = await Promise.all([first, second])

    expect(result1).toEqual({ succeeded: ['item-1', 'item-2'], failed: [] })
    expect(result2).toBe(result1)
    // The first upload was built before the second marking, so the second pass uploads again
    expect(mockPutSnapshots).toHaveBeenCalledTimes(2)
    expect(onProgress1).toHaveBeenLastCalledWith(2, 2)
    expect(onProgress2).toHaveBeenLastCalledWith(2, 2)
  })

  it('lets a caller stop waiting without stopping the rewrite for the others', async () => {
    let releaseUploads!: () => void
    const uploadsReleased = new Promise<void>(resolve => { releaseUploads = resolve })
    mockPutSnapshots.mockImplementation(async () => {
      await uploadsReleased
      return { success: true }
    })
    const controller = new AbortController()

    const first = rewriter.request(REWRITE)
    const second = rewriter.request({ ...REWRITE, signal: controller.signal })
    await vi.waitFor(() => expect(mockPutSnapshots).toHaveBeenCalled())
    controller.abort(new Error('Caller 2 cancelled'))

    await expect(second).rejects.toThrow('Caller 2 cancelled')
    releaseUploads()
    expect(await first).toEqual({ succeeded: ['item-1', 'item-2'], failed: [] })
  })

  it('cancels a pass, rejecting its callers, while the items it marked still go up', async () => {
    let releaseUpload!: () => void
    mockPutSnapshots.mockImplementation(() => new Promise(resolve => {
      releaseUpload = () => resolve({ success: true })
    }))
    const { rewriter: cancelling, outcomes } = createRewriter(deps)

    const running = cancelling.request(REWRITE)
    await vi.waitFor(() => expect(mockPutSnapshots).toHaveBeenCalledTimes(1))
    cancelling.cancel()
    releaseUpload()

    await expect(running).rejects.toThrow('Re-encryption cancelled')
    await vi.waitFor(() => expect(outcomes).toEqual(['success']))
    expect(cancelling.stage).toBeNull()
    expect(deps.state.dirtyCount).toBe(0)
  })
})
