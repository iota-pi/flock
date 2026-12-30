import { SyncEventProcessor, type SyncEventProcessorCallbacks } from './SyncEventProcessor'
import { createFakeSink, createFakeTelemetry } from './__test__/fakeHost'
import type { ManualRecoveryEntry } from '../shared/manualRecoveryStore'
import type { ItemId } from '@vault/shared'

/** Callbacks that do nothing, apart from those given */
function createCallbacks(overrides: Partial<SyncEventProcessorCallbacks> = {}): SyncEventProcessorCallbacks {
  return {
    onKeyVersionMissing: vi.fn(),
    onLocalDataUnavailable: vi.fn(),
    onActivity: vi.fn(),
    onTokenRefreshNeeded: vi.fn(),
    onDisplaced: vi.fn(),
    ...overrides,
  }
}

describe('SyncEventProcessor', () => {
  let processor: SyncEventProcessor
  let onKeyVersionMissing: ReturnType<typeof vi.fn<(kver?: string) => void>>
  let sink: ReturnType<typeof createFakeSink>
  let telemetry: ReturnType<typeof createFakeTelemetry>
  let updateItemsSpy: ReturnType<typeof createFakeSink>['updateItems']

  beforeEach(() => {
    sink = createFakeSink()
    telemetry = createFakeTelemetry()
    onKeyVersionMissing = vi.fn<(kver?: string) => void>()
    processor = new SyncEventProcessor(sink, createCallbacks({ onKeyVersionMissing }), telemetry)
    updateItemsSpy = sink.updateItems
  })

  afterEach(() => {
    processor.reset()
    vi.useRealTimers()
  })

  it('passes migrationRequired to the sink', () => {
    const onMigrationRequired = vi.fn()
    const migratingProcessor = new SyncEventProcessor({ ...sink, onMigrationRequired }, createCallbacks(), telemetry)

    migratingProcessor.handleSyncEvent({ type: 'migrationRequired', reason: 'account' })

    expect(onMigrationRequired).toHaveBeenCalledWith('account')
  })

  it('updates sync status on statusChange event', () => {
    processor.handleSyncEvent({ type: 'statusChange', status: 'syncing' })
    expect(sink.state.syncStatus).toBe('syncing')
  })

  it('passes syncProgress to the sink', () => {
    const progress = { pendingItems: 2, quarantinedItems: 1, lastSyncedAt: 1000 }
    processor.handleSyncEvent({ type: 'syncProgress', progress })
    expect(sink.state.syncProgress).toEqual(progress)
  })

  it('batches item updates below ITEM_UPDATE_BATCH_MAX via setTimeout', async () => {
    vi.useFakeTimers()

    processor.handleSyncEvent({
      type: 'itemUpdated',
      id: 'item-1',
      item: { id: 'item-1', name: 'Item 1' } as any,
    })

    expect(updateItemsSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(updateItemsSpy).toHaveBeenCalledWith([
      { id: 'item-1', item: expect.objectContaining({ id: 'item-1' }) },
    ])
  })

  it('flushes immediately when reaching ITEM_UPDATE_BATCH_MAX (50 items)', () => {
    for (let i = 0; i < 50; i++) {
      processor.handleSyncEvent({
        type: 'itemUpdated',
        id: `item-${i}`,
        item: { id: `item-${i}` } as any,
      })
    }

    expect(updateItemsSpy).toHaveBeenCalledTimes(1)
    expect(updateItemsSpy).toHaveBeenCalledWith(
      expect.arrayContaining([
        { id: 'item-0', item: expect.objectContaining({ id: 'item-0' }) },
        { id: 'item-49', item: expect.objectContaining({ id: 'item-49' }) },
      ])
    )
  })

  it('delegates keyVersionMissing event to callback', () => {
    processor.handleSyncEvent({ type: 'keyVersionMissing', kver: 'kver-42' })
    expect(onKeyVersionMissing).toHaveBeenCalledWith('kver-42')
  })

  it('handles quotaExceeded and quotaResolved events', () => {
    processor.handleSyncEvent({
      type: 'quotaExceeded',
      message: 'Storage quota exceeded',
    })
    expect(sink.state.isQuotaExceeded).toBe(true)
    expect(sink.state.syncWarning).toBe('Storage quota exceeded')

    processor.handleSyncEvent({ type: 'quotaResolved' })
    expect(sink.state.isQuotaExceeded).toBe(false)
    expect(sink.state.syncWarning).toBeNull()
  })

  it("leaves the sync status to the worker's statusChange events", () => {
    processor.handleSyncEvent({ type: 'statusChange', status: 'idle' })

    processor.handleSyncEvent({ type: 'authFailure', message: 'Session expired' })
    processor.handleSyncEvent({ type: 'quotaExceeded', message: 'Storage quota exceeded' })
    processor.handleSyncEvent({ type: 'quotaResolved' })
    processor.handleSyncEvent({ type: 'snapshotFailed', itemId: 'item-1' as ItemId, message: 'Snapshot failed' })
    expect(sink.state.syncStatus).toBe('idle')

    processor.handleSyncEvent({ type: 'statusChange', status: 'degraded' })
    expect(sink.state.syncStatus).toBe('degraded')
  })

  it('on quotaResolved, leaves a warning that replaced the quota warning', () => {
    processor.handleSyncEvent({ type: 'quotaExceeded', message: 'Storage quota exceeded' })
    sink.setSyncWarning('Sync connection lost. Reconnecting...')

    processor.handleSyncEvent({ type: 'quotaResolved' })
    expect(sink.state.syncWarning).toBe('Sync connection lost. Reconnecting...')
  })

  it('on quotaResolved, leaves a warning from another event even if it mentions storage', () => {
    processor.handleSyncEvent({ type: 'quotaExceeded', message: 'Storage quota exceeded' })
    processor.handleSyncEvent({ type: 'snapshotFailed', itemId: 'item-1' as ItemId, message: 'Storage write failed' })

    processor.handleSyncEvent({ type: 'quotaResolved' })
    expect(sink.state.syncWarning).toBe('Storage write failed')
  })

  it('sets the sync warning on snapshotFailed event', () => {
    processor.handleSyncEvent({
      type: 'snapshotFailed',
      itemId: 'item-1' as ItemId,
      message: 'Snapshot sync failed for item item-1: Document data not available. Changes are stored locally only.',
    })

    expect(sink.state.syncWarning).toBe(
      'Snapshot sync failed for item item-1: Document data not available. Changes are stored locally only.',
    )
  })

  it('manages recovery entries and subscriber notifications', () => {
    const listener = vi.fn()
    const unsubscribe = processor.subscribeRecoveryItems(listener)

    // Initial subscribe invokes immediately with current entries
    expect(listener).toHaveBeenCalledWith([])

    const mockEntries: ManualRecoveryEntry[] = [
      { itemId: 'item-1' as ItemId, reason: 'error', detail: { code: 'unspecified' }, kind: 'pullDecryption', createdAt: 123 },
    ]
    processor.handleSyncEvent({ type: 'recoveryItemsChanged', entries: mockEntries })

    expect(listener).toHaveBeenCalledWith(mockEntries)

    unsubscribe()
    processor.handleSyncEvent({ type: 'recoveryItemsChanged', entries: [] })
    expect(listener).toHaveBeenCalledTimes(2) // Not called after unsubscribe
  })

  it('resets state on reset()', async () => {
    vi.useFakeTimers()
    processor.handleSyncEvent({
      type: 'recoveryItemsChanged',
      entries: [{ itemId: 'item-1' as ItemId, reason: 'error', detail: { code: 'unspecified' }, kind: 'pullDecryption', createdAt: 123 }],
    })
    const listener = vi.fn()
    processor.subscribeRecoveryItems(listener)

    processor.handleSyncEvent({
      type: 'itemUpdated',
      id: 'item-cancelled',
      item: { id: 'item-cancelled' } as any,
    })

    processor.reset()

    await vi.advanceTimersByTimeAsync(50)
    expect(updateItemsSpy).not.toHaveBeenCalled()
    expect(listener).toHaveBeenLastCalledWith([])
    const lateListener = vi.fn()
    processor.subscribeRecoveryItems(lateListener)
    expect(lateListener).toHaveBeenCalledWith([])
  })

  it('delegates tokenRefreshNeeded event to callback', () => {
    const onTokenRefreshNeeded = vi.fn()
    processor = new SyncEventProcessor(sink, createCallbacks({ onTokenRefreshNeeded }), telemetry)

    processor.handleSyncEvent({ type: 'tokenRefreshNeeded' })
    expect(onTokenRefreshNeeded).toHaveBeenCalledTimes(1)
  })

  it('notifies reencryptProgress subscribers and supports unsubscription', () => {
    const progressListener = vi.fn()
    const unsubscribe = processor.subscribeReencryptProgress(progressListener)

    processor.handleSyncEvent({ type: 'reencryptProgress', done: 5, total: 20 })
    expect(progressListener).toHaveBeenCalledWith(5, 20)

    unsubscribe()
    processor.handleSyncEvent({ type: 'reencryptProgress', done: 10, total: 20 })
    expect(progressListener).toHaveBeenCalledTimes(1)
  })

  it('logs mutationFailed events, and tells the sink without the error text', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    processor.handleSyncEvent({
      type: 'mutationFailed',
      mutationType: 'edit',
      reason: 'deleted',
      error: 'Network timeout',
    })

    expect(errorSpy).toHaveBeenCalledWith(
      '[SyncEventProcessor] Mutation edit failed: Network timeout'
    )
    expect(sink.onMutationFailed).toHaveBeenCalledExactlyOnceWith({ mutationType: 'edit', reason: 'deleted' })
    errorSpy.mockRestore()
  })

  it('logs reencryptProgress listener errors with [SyncEventProcessor] tag', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const throwingListener = vi.fn(() => {
      throw new Error('Listener crash')
    })
    processor.subscribeReencryptProgress(throwingListener)

    processor.handleSyncEvent({ type: 'reencryptProgress', done: 1, total: 5 })

    expect(errorSpy).toHaveBeenCalledWith(
      '[SyncEventProcessor] Error in reencryptProgress listener:',
      expect.any(Error)
    )
    errorSpy.mockRestore()
  })

  it('captures workerError events to telemetry with stack and tags', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const captureMock = telemetry.captureException

    processor.handleSyncEvent({
      type: 'workerError',
      error: {
        name: 'AutomergeWasmError',
        message: 'Out of memory during sync commit',
        stack: 'Error: Out of memory\n    at Automerge.change (automerge.wasm:1:123)',
      },
    })

    expect(captureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'AutomergeWasmError',
        message: 'Out of memory during sync commit',
        stack: 'Error: Out of memory\n    at Automerge.change (automerge.wasm:1:123)',
      }),
      { origin: 'sync-worker' }
    )

    errorSpy.mockRestore()
  })
})
