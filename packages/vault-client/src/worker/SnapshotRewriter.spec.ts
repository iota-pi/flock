import { MAX_REWRITE_POLLS, SnapshotRewriter } from './SnapshotRewriter'
import { SnapshotPusher } from './SnapshotPusher'
import { SnapshotSchedule } from './SnapshotSchedule'
import type { ItemSyncState } from './ItemSyncState'
import type { ItemId, ManifestEntry } from '@vault/shared'
import { OversizedItems } from './OversizedItems'
import { RecoveryManager } from './RecoveryManager'
import { ClientEventHub } from './SyncEventHub'
import type { SnapshotBuilder } from './SnapshotBuilder'
import { SyncApiClient } from './SyncApiClient'
import { SyncSessionState } from './SyncSessionState'
import { upsertManualRecoveryEntry } from '../shared/manualRecoveryStore'
import { spyOnVaultTrpc } from './__test__/testUtils'
import { spyOnExports } from '../../test/moduleMocks'
import { setApiAuthToken } from '../keys/runtime'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'

/** Never opened, as its functions are mocked */
const recoveryStore = manualRecoveryStoreModule.createManualRecoveryStore('test-account')

/** The dirty queue, with a tick for each marking as `ItemSyncState` keeps it */
class DirtyQueue {
  private readonly ticks = new Map<ItemId, number>()
  private lastTick = 0
  readonly flushPendingSave = vi.fn()
  readonly raiseBaseVersion = vi.fn()
  readonly isHeld = vi.fn(() => false)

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

const OLD_KEY = '1'
const NEW_KEY = '2'
const REWRITE = { belowKeyVersion: NEW_KEY }

const id = (name: string) => name as ItemId
const payload = (kver?: string) => ({ iv: 'iv', cipher: 'cipher', ...(kver ? { kver } : {}) })

/**
 * A rewriter with the pusher whose snapshot phase uploads what it marks, and a server that keeps each
 * item's key version. Polls run one after another, as the orchestrator's do. The device has `items`,
 * all stored under the old key, and has just rotated to the new one. It catches up in the poll numbered
 * `caughtUpAfter`, so by default it already has.
 */
function setUp({ items = ['item-1', 'item-2'], ...options }: {
  items?: string[]
  caughtUpAfter?: number
  maxPayloadBytes?: number
} = {}) {
  const state = new DirtyQueue()
  const session = new SyncSessionState()
  const schedule = new SnapshotSchedule({ state: state as unknown as ItemSyncState, session, onDueChanged: vi.fn() })
  const catchUp = { isCaughtUp: !options.caughtUpAfter }
  const apiClient = new SyncApiClient()
  let activeKey = NEW_KEY
  const stored = new Map<string, Omit<ManifestEntry, 'itemId'>>(
    items.map(item => [item, { version: 1, heads: payload(OLD_KEY) }]),
  )
  const listManifest = () => Array.from(stored, ([item, entry]) => ({ ...entry, itemId: id(item) }))

  const fetchManifest = vi.fn(async () => ({ success: true, manifest: listManifest() }))
  const store = (input: { snapshots: Array<{ itemId: ItemId; heads?: ManifestEntry['heads'] }> }) => {
    for (const { itemId, heads } of input.snapshots) stored.set(itemId, { version: 2, heads })
    return {
      success: true,
      persisted: input.snapshots.length,
      results: input.snapshots.map(({ itemId }) => ({ itemId, version: 2 })),
    }
  }
  const putSnapshots = vi.fn(async (input: any) => store(input))
  spyOnVaultTrpc({ putSnapshots, fetchManifest })

  const build = vi.fn<SnapshotBuilder['build']>(async itemId => ({
    type: 'success',
    snapshot: { itemId, snapshot: payload(activeKey), heads: payload(activeKey) },
    heads: ['head'],
  }))

  // Each needs the next: the rewriter polls, a poll runs the pusher, and the pusher tells the rewriter
  const parts = {} as { rewriter: SnapshotRewriter; pusher: SnapshotPusher }
  let lastPoll: Promise<unknown> = Promise.resolve()
  let polls = 0
  const poll = vi.fn((): Promise<boolean> => {
    const run = lastPoll.then(async () => {
      if (!session.isOperational) return false
      polls += 1
      if (polls === options.caughtUpAfter) catchUp.isCaughtUp = true
      try {
        await parts.pusher.pushDue(new AbortController().signal)
        return true
      } catch {
        return false
      }
    })
    lastPoll = run
    return run
  })
  parts.rewriter = new SnapshotRewriter({
    accountId: 'test-account',
    schedule,
    state,
    indexManager: { listItemIds: async () => items.map(id) },
    apiClient,
    session,
    catchUp,
    runPollNow: poll,
  })
  const recoveryManager = new RecoveryManager({ store: recoveryStore, eventHub: new ClientEventHub() })
  parts.pusher = new SnapshotPusher({
    accountId: 'test-account',
    session,
    schedule,
    state: state as unknown as ItemSyncState,
    builder: { build },
    pushToLog: vi.fn().mockResolvedValue(undefined),
    isRefused: () => false,
    storeDocs: vi.fn().mockResolvedValue(undefined),
    onSnapshotStored: details => parts.rewriter.onSnapshotStored(details),
    conflicts: { settle: async () => [] },
    recoveryManager,
    oversizedItems: new OversizedItems({ recoveryManager, eventHub: new ClientEventHub() }),
    apiClient,
    eventHub: new ClientEventHub(),
    maxPayloadBytes: options.maxPayloadBytes,
    runPollNow: poll,
    hasPendingMarks: () => false,
  })

  return {
    rewriter: parts.rewriter,
    state, schedule, session, stored, listManifest, store, fetchManifest, putSnapshots, build, poll,
    uploads: () => putSnapshots.mock.calls.map(([input]) => input.snapshots.map((s: { itemId: ItemId }) => s.itemId)),
    setActiveKey: (kver: string) => { activeKey = kver },
  }
}

beforeEach(() => {
  setApiAuthToken('mock-token')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  spyOnExports(manualRecoveryStoreModule, {
    upsertManualRecoveryEntry: vi.fn().mockResolvedValue({ entry: { id: 'mock-entry' }, changed: true }),
    readManualRecoveryCount: vi.fn().mockResolvedValue(0),
  })
})

describe('SnapshotRewriter.request', () => {
  it('marks the items dirty, saving the flags at once, and polls until they are uploaded', async () => {
    const { rewriter, state, poll, uploads } = setUp()
    const onProgress = vi.fn()

    const result = await rewriter.request({ ...REWRITE, onProgress })

    expect(result).toEqual({ succeeded: ['item-1', 'item-2'], failed: [] })
    expect(uploads()).toEqual([['item-1', 'item-2']])
    expect(state.flushPendingSave).toHaveBeenCalled()
    expect(state.dirtyCount).toBe(0)
    expect(poll).toHaveBeenCalledTimes(1)
    expect(onProgress.mock.calls).toEqual([[0, 2], [1, 2], [2, 2], [2, 2]])
  })

  it('rewrites only items whose heads are under an older key, comparing versions as numbers', async () => {
    const { rewriter, stored, setActiveKey, uploads } = setUp({ items: ['old', 'current', 'newer', 'no-kver'] })
    stored.set('old', { version: 1, heads: payload('9') })
    stored.set('current', { version: 1, heads: payload('10') })
    stored.set('newer', { version: 1, heads: payload('11') })
    stored.set('no-kver', { version: 1, heads: payload() })
    setActiveKey('10')

    const result = await rewriter.request({ belowKeyVersion: '10' })

    expect(result).toEqual({ succeeded: ['old', 'no-kver'], failed: [] })
    expect(uploads()).toEqual([['old', 'no-kver']])
  })

  it("rewrites items whose key it can't tell, but not ones the server has deleted", async () => {
    const { rewriter, stored } = setUp({ items: ['headless', 'missing', 'deleted'] })
    stored.set('headless', { version: 1 })
    stored.delete('missing')
    stored.set('deleted', { version: 2, isDeleted: true })

    expect(await rewriter.request(REWRITE)).toEqual({ succeeded: ['headless', 'missing'], failed: [] })
  })

  it('finishes without a poll when nothing is left', async () => {
    const { rewriter, stored, poll } = setUp({ items: ['item-1'] })
    stored.set('item-1', { version: 1, heads: payload(NEW_KEY) })
    const onProgress = vi.fn()

    expect(await rewriter.request({ ...REWRITE, onProgress })).toEqual({ succeeded: [], failed: [] })

    expect(onProgress).toHaveBeenCalledWith(0, 0)
    expect(poll).not.toHaveBeenCalled()
  })

  // The manifest comes from an index, which can be a moment behind the uploads
  it('trusts the server storing a snapshot over a manifest that still shows the old key', async () => {
    const { rewriter, fetchManifest, listManifest } = setUp()
    const before = listManifest()
    fetchManifest.mockImplementation(async () => ({ success: true, manifest: before }))

    expect(await rewriter.request(REWRITE)).toEqual({ succeeded: ['item-1', 'item-2'], failed: [] })
    expect(fetchManifest).toHaveBeenCalledTimes(1)
  })

  it('counts no snapshot stored under the old key, such as one a poll in flight had built', async () => {
    const { rewriter, schedule, poll, putSnapshots, store, setActiveKey, uploads } = setUp({ items: ['item-1'] })
    let release!: () => void
    putSnapshots.mockImplementationOnce(async input => {
      await new Promise<void>(resolve => { release = resolve })
      return store(input)
    })
    setActiveKey(OLD_KEY)
    schedule.markItemsDirtyNow([id('item-1')])
    void poll()
    await vi.waitFor(() => expect(putSnapshots).toHaveBeenCalled())
    setActiveKey(NEW_KEY)
    const onProgress = vi.fn()

    const request = rewriter.request({ ...REWRITE, onProgress })
    await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(2))
    release()

    expect(await request).toEqual({ succeeded: ['item-1'], failed: [] })
    expect(uploads()).toEqual([['item-1'], ['item-1']])
    expect(onProgress.mock.calls).toEqual([[0, 1], [1, 1], [1, 1]])
  })

  it('counts an item edited during its upload as done, without polling for the edit', async () => {
    const { rewriter, state, poll, putSnapshots, store } = setUp({ items: ['item-1'] })
    putSnapshots.mockImplementationOnce(async input => {
      state.markDirty(id('item-1'))
      return store(input)
    })

    expect(await rewriter.request(REWRITE)).toEqual({ succeeded: ['item-1'], failed: [] })

    expect(poll).toHaveBeenCalledTimes(1)
    expect(state.isDirty(id('item-1'))).toBe(true)
  })

  it('counts an item deleted during the rewrite as done', async () => {
    const { rewriter, state, stored, build } = setUp({ items: ['item-1'] })
    build.mockImplementationOnce(async () => {
      // As a manifest delete does
      stored.set('item-1', { version: 2, isDeleted: true })
      state.clearDirty(id('item-1'))
      return { type: 'held' }
    })

    expect(await rewriter.request(REWRITE)).toEqual({ succeeded: ['item-1'], failed: [] })
  })

  it('fails an item the snapshot phase quarantines, rewriting the rest', async () => {
    const { rewriter, build, poll } = setUp({ items: ['item-1', 'item-bad', 'item-2'] })
    const buildItem = build.getMockImplementation()!
    build.mockImplementation(async (itemId, ...rest) => (
      itemId === 'item-bad' ? { type: 'error', reason: 'Corrupt document' } : buildItem(itemId, ...rest)
    ))
    const onProgress = vi.fn()

    const result = await rewriter.request({ ...REWRITE, onProgress })

    expect(result).toEqual({ succeeded: ['item-1', 'item-2'], failed: [{ itemId: 'item-bad', error: expect.any(String) }] })
    expect(poll).toHaveBeenCalledTimes(MAX_REWRITE_POLLS)
    expect(upsertManualRecoveryEntry).toHaveBeenCalledWith(recoveryStore, {
      itemId: 'item-bad',
      kind: 'snapshotFailure',
      detail: { code: 'snapshotFailed', stage: 'build' },
    })
    expect(onProgress).toHaveBeenLastCalledWith(3, 3)
  })

  it('fails an oversized item at the first poll, as the snapshot phase quarantines it', async () => {
    const { rewriter, poll, putSnapshots } = setUp({ items: ['item-1'], maxPayloadBytes: 10 })

    const result = await rewriter.request(REWRITE)

    expect(result).toEqual({ succeeded: [], failed: [{ itemId: 'item-1', error: expect.any(String) }] })
    expect(poll).toHaveBeenCalledTimes(1)
    expect(putSnapshots).not.toHaveBeenCalled()
  })

  // Nothing is wrong with it, so it stays dirty and a later poll rewrites it, as for any dirty item
  it('fails an item still waiting after its polls without quarantining it, leaving it dirty', async () => {
    const { rewriter, build, state, poll } = setUp({ items: ['item-1'] })
    build.mockResolvedValue({ type: 'deferred' })

    const result = await rewriter.request(REWRITE)

    expect(result).toEqual({ succeeded: [], failed: [{ itemId: 'item-1', error: expect.any(String) }] })
    expect(poll).toHaveBeenCalledTimes(MAX_REWRITE_POLLS)
    expect(upsertManualRecoveryEntry).not.toHaveBeenCalled()
    expect(state.isDirty(id('item-1'))).toBe(true)
  })
})

describe('SnapshotRewriter stopping early', () => {
  it('needs a session token', async () => {
    const { rewriter } = setUp()
    setApiAuthToken('')

    await expect(rewriter.request(REWRITE)).rejects.toThrow('No active session token available')
  })

  it('marks nothing while offline', async () => {
    const { rewriter, session, state } = setUp()
    session.setOnline(false)

    await expect(rewriter.request(REWRITE)).rejects.toThrow('offline')

    expect(state.dirtyCount).toBe(0)
  })

  it('marks nothing when the manifest cannot be fetched', async () => {
    const { rewriter, fetchManifest, state } = setUp()
    fetchManifest.mockRejectedValue(new TypeError('Failed to fetch'))

    await expect(rewriter.request(REWRITE)).rejects.toThrow('sync could not finish')

    expect(state.dirtyCount).toBe(0)
  })

  it('rejects when a poll fails, quarantining nothing and leaving the items for later polls', async () => {
    const { rewriter, putSnapshots, poll, state } = setUp()
    putSnapshots.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await expect(rewriter.request(REWRITE)).rejects.toThrow('sync could not finish')

    expect(poll).toHaveBeenCalledTimes(1)
    expect(upsertManualRecoveryEntry).not.toHaveBeenCalled()
    expect(state.listDirty()).toEqual(['item-1', 'item-2'])

    await poll()
    expect(state.dirtyCount).toBe(0)
  })

  it('rejects when no poll can run, such as once another tab has taken over', async () => {
    const { rewriter, state, poll } = setUp()
    poll.mockResolvedValueOnce(false)

    await expect(rewriter.request(REWRITE)).rejects.toThrow('sync could not finish')

    expect(state.dirtyCount).toBe(2)
  })

  it('rejects at the storage quota, leaving the items dirty, and tries again at once for a new request', async () => {
    const { rewriter, putSnapshots, session, state } = setUp()
    putSnapshots.mockRejectedValueOnce(Object.assign(new Error('QUOTA_EXCEEDED'), {
      data: { code: 'TOO_MANY_REQUESTS', httpStatus: 429 },
    }))

    await expect(rewriter.request(REWRITE)).rejects.toThrow('one of its quotas')
    expect(putSnapshots).toHaveBeenCalledTimes(1)
    expect(state.dirtyCount).toBe(2)
    expect(session.outboundQuota.isDeferred()).toBe(true)

    expect((await rewriter.request(REWRITE)).succeeded).toEqual(['item-1', 'item-2'])
    expect(session.outboundQuota.isDeferred()).toBe(false)
  })
})

describe('SnapshotRewriter catching up', () => {
  const NEVER = Infinity
  const start = {
    prepare: (rewriter: SnapshotRewriter) => rewriter.prepare(),
    request: (rewriter: SnapshotRewriter) => rewriter.request(REWRITE),
  }

  it('polls until the device has caught up, so it never replaces a snapshot it has not merged', async () => {
    const { rewriter, state, fetchManifest, poll } = setUp({ caughtUpAfter: 2 })
    fetchManifest.mockImplementationOnce(async () => {
      expect(poll).toHaveBeenCalledTimes(2)
      expect(state.dirtyCount).toBe(0)
      throw new Error('Read once caught up')
    })

    await expect(rewriter.request(REWRITE)).rejects.toThrow('Read once caught up')

    expect((await rewriter.request(REWRITE)).succeeded).toEqual(['item-1', 'item-2'])
    expect(poll).toHaveBeenCalledTimes(3)
  })

  it('prepares by catching up as a request would, without rewriting anything', async () => {
    const { rewriter, state, fetchManifest, poll } = setUp({ caughtUpAfter: 1 })

    await rewriter.prepare()
    await rewriter.prepare()

    expect(poll).toHaveBeenCalledTimes(1)
    expect(fetchManifest).not.toHaveBeenCalled()
    expect(state.dirtyCount).toBe(0)
  })

  it.each(['prepare', 'request'] as const)('%s rejects at the first poll that fails, marking nothing', async call => {
    const { rewriter, state, poll } = setUp({ caughtUpAfter: NEVER })
    poll.mockResolvedValueOnce(false)

    await expect(start[call](rewriter)).rejects.toThrow('could not start because sync could not finish')

    expect(poll).toHaveBeenCalledTimes(1)
    expect(state.dirtyCount).toBe(0)
  })

  it.each(['prepare', 'request'] as const)('%s gives up if its polls succeed without catching up', async call => {
    const { rewriter, state, poll } = setUp({ caughtUpAfter: NEVER })

    await expect(start[call](rewriter)).rejects.toThrow('could not start because sync could not finish')

    expect(poll).toHaveBeenCalledTimes(MAX_REWRITE_POLLS)
    expect(state.dirtyCount).toBe(0)
  })

  it.each(['prepare', 'request'] as const)('%s stops at once when cancelled, though its poll goes on', async call => {
    const { rewriter, state, poll } = setUp({ caughtUpAfter: NEVER })
    poll.mockImplementationOnce(() => new Promise(() => {}))
    const running = start[call](rewriter)
    await vi.waitFor(() => expect(poll).toHaveBeenCalled())

    rewriter.cancel()

    await expect(running).rejects.toThrow('Re-encryption cancelled')
    expect(poll).toHaveBeenCalledTimes(1)
    expect(state.dirtyCount).toBe(0)
  })
})

describe('SnapshotRewriter callers', () => {
  /** Holds back the first upload until `release` is called */
  function holdUpload({ putSnapshots, store }: ReturnType<typeof setUp>): { release: () => void } {
    const held = { release: () => {} }
    putSnapshots.mockImplementationOnce(async input => {
      await new Promise<void>(resolve => { held.release = resolve })
      return store(input)
    })
    return held
  }

  it('stops at once, marking nothing, when the signal is already aborted', async () => {
    const { rewriter, state } = setUp()

    await expect(rewriter.request({ ...REWRITE, signal: AbortSignal.abort(new Error('User cancelled')) }))
      .rejects.toThrow('User cancelled')

    expect(state.dirtyCount).toBe(0)
  })

  it('uploads once for two requests that overlap', async () => {
    const device = setUp()
    const held = holdUpload(device)

    const first = device.rewriter.request(REWRITE)
    const second = device.rewriter.request(REWRITE)
    await vi.waitFor(() => expect(device.putSnapshots).toHaveBeenCalled())
    held.release()

    expect(await first).toEqual({ succeeded: ['item-1', 'item-2'], failed: [] })
    expect(await second).toEqual({ succeeded: [], failed: [] })
    expect(device.putSnapshots).toHaveBeenCalledTimes(1)
  })

  it('lets a request waiting its turn stop without stopping the one under way', async () => {
    const device = setUp()
    const held = holdUpload(device)
    const controller = new AbortController()

    const first = device.rewriter.request(REWRITE)
    const second = device.rewriter.request({ ...REWRITE, signal: controller.signal })
    await vi.waitFor(() => expect(device.putSnapshots).toHaveBeenCalled())
    controller.abort(new Error('Caller 2 cancelled'))

    await expect(second).rejects.toThrow('Caller 2 cancelled')
    held.release()
    expect((await first).succeeded).toEqual(['item-1', 'item-2'])
  })

  it('rejects every caller when cancelled, while the items already marked still go up', async () => {
    const device = setUp()
    const held = holdUpload(device)

    const first = device.rewriter.request(REWRITE)
    const second = device.rewriter.request(REWRITE)
    await vi.waitFor(() => expect(device.putSnapshots).toHaveBeenCalled())
    device.rewriter.cancel()

    await expect(first).rejects.toThrow('Re-encryption cancelled')
    await expect(second).rejects.toThrow('Re-encryption cancelled')
    held.release()
    await vi.waitFor(() => expect(device.state.dirtyCount).toBe(0))
  })

  it('marks nothing when cancelled while fetching the manifest', async () => {
    const { rewriter, fetchManifest, state, listManifest } = setUp()
    let respond!: () => void
    fetchManifest.mockImplementationOnce(() => new Promise(resolve => {
      respond = () => resolve({ success: true, manifest: listManifest() })
    }))

    const running = rewriter.request(REWRITE)
    await vi.waitFor(() => expect(fetchManifest).toHaveBeenCalled())
    rewriter.cancel()
    respond()

    await expect(running).rejects.toThrow('Re-encryption cancelled')
    expect(state.dirtyCount).toBe(0)
  })

  it('lets a request start again after a cancelled one', async () => {
    const { rewriter, poll } = setUp({ caughtUpAfter: 1 })
    poll.mockImplementationOnce(() => new Promise(() => {}))
    const first = rewriter.request(REWRITE)
    await vi.waitFor(() => expect(poll).toHaveBeenCalled())
    rewriter.cancel()
    await expect(first).rejects.toThrow('Re-encryption cancelled')

    expect((await rewriter.request(REWRITE)).succeeded).toEqual(['item-1', 'item-2'])
  })
})
