import { SyncWorker, exposeSyncWorker, type SyncWorkerConfig } from './sync.worker'
import { getVaultStorageNames } from '../shared/storageNames'
import { getApiAuthToken } from '../keys/runtime'
import { classifySyncError } from '../utils/errorClassifier'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import type { ItemId } from '@vault/shared'
import * as keyring from '../keys/Keyring'
import * as docStoreModule from './docStore'
import * as automergeModule from './utils/automerge'
import { spyOnExports } from '../../test/moduleMocks'
import * as comlinkModule from 'comlink'
import * as Automerge from '@automerge/automerge/slim'
import * as syncWorkerContext from './SyncWorkerContext'
import type { SyncWorkerContextConfig } from './SyncWorkerContext'
import type { DocHandle } from '@automerge/automerge-repo/slim'
import type { RepoDoc } from './docStore/AutomergeDocStore'
import { SyncSessionState } from './SyncSessionState'
import { SyncStatusManager } from './SyncStatusManager'


// Mock SyncWorkerContext — the worker delegates all service management here
const mockContextInitialize = vi.fn().mockResolvedValue(undefined)
const mockContextShutdown = vi.fn().mockResolvedValue(undefined)
const mockContextRetrySave = vi.fn().mockResolvedValue({ success: true })
const mockIndexManagerListItemIds = vi.fn().mockResolvedValue([])
const mockIndexManagerAddItemIds = vi.fn().mockResolvedValue(undefined)
const mockRecoveryManagerResolveQuarantines = vi.fn().mockResolvedValue(undefined)
const mockRecoveryManagerUnquarantine = vi.fn().mockResolvedValue(undefined)
const mockItemOperationsMutateItem = vi.fn().mockResolvedValue(undefined)
const mockRecoveryManagerListRecoveryItems = vi.fn().mockResolvedValue([])
const mockContextSetOnlineState = vi.fn()
const mockOrchestratorFlush = vi.fn()
const mockAccountSettingsHandleSettingsDoc = vi.fn()

const mockRepoFind = vi.fn().mockImplementation(() => Promise.resolve({
  on: vi.fn(),
  off: vi.fn(),
  doc: vi.fn().mockReturnValue({ id: 'item-1', name: 'Original Item' }),
  documentId: 'mock-doc-id',
}))

const workerConfig: SyncWorkerConfig = {
  endpoint: '',
  storageNames: getVaultStorageNames(),
}

beforeEach(() => {
  spyOnExports(keyring, {
    Keyring: class {
      load = vi.fn().mockResolvedValue(undefined)
    },
  })
  spyOnExports(docStoreModule, {
    AutomergeDocStore: class {},
  })
  spyOnExports(automergeModule, {
    toAutomergeUrlFromItemId: vi.fn().mockReturnValue('automerge:item-1'),
    isIndexDocument: (id: string) => id === '__account_index__',
  })
  spyOnExports(comlinkModule, {
    expose: vi.fn(),
  })
  spyOnExports(Automerge, {
    initializeWasm: vi.fn().mockResolvedValue(undefined),
    save: vi.fn().mockReturnValue(new Uint8Array([1, 2, 3])),
    from: vi.fn(),
  })
  spyOnExports(syncWorkerContext, {
    SyncWorkerContext: class MockSyncWorkerContext {
      // The callbacks the worker passes, which tests call as the real context's components would
      constructor(readonly config: SyncWorkerContextConfig) {
        this.statusManager = new SyncStatusManager(config.clientEventHub, this.session)
      }

      // Public properties accessed by SyncWorker
      accountId = 'test-account'
      session = new SyncSessionState()
      statusManager: SyncStatusManager
      services = {
        repo: { find: mockRepoFind, handles: {} },
        indexManager: {
          listItemIds: mockIndexManagerListItemIds,
          addItemIds: mockIndexManagerAddItemIds,
          removeItemIds: vi.fn().mockResolvedValue(undefined),
        },
        accountSettings: {
          isSettingsDoc: (id: string) => id === 'settings-test-account',
          handleSettingsDoc: mockAccountSettingsHandleSettingsDoc,
          mutate: vi.fn().mockResolvedValue(undefined),
        },
        itemOperations: {
          mutateItem: mockItemOperationsMutateItem,
        },
        snapshotPusher: {
          flushPendingSnapshots: vi.fn().mockResolvedValue(undefined),
        },
        orchestrator: {
          flush: mockOrchestratorFlush,
          shutdown: vi.fn().mockResolvedValue(undefined),
        },
        manifestSyncManager: {
          sync: vi.fn().mockResolvedValue(undefined),
        },
        docStore: {
          // SyncWorker.bindItemHandle decodes through the doc store; return a clean item shape
          decodeSnapshot: vi.fn().mockImplementation((id: string, doc: unknown) => (doc ? ({ ...(doc as object), id }) : null)),
        },
        recoveryManager: {
          resolveQuarantines: mockRecoveryManagerResolveQuarantines,
          listRecoveryItems: mockRecoveryManagerListRecoveryItems,
          unquarantine: mockRecoveryManagerUnquarantine,
        },
        wal: {
          readAll: vi.fn().mockResolvedValue(new Map()),
          append: vi.fn().mockResolvedValue(undefined),
        },
        snapshotRewriter: {
          request: vi.fn().mockResolvedValue({ succeeded: [], failed: [] }),
        },
        itemRecoveryService: {
          retryRecoveryItem: vi.fn().mockResolvedValue(undefined),
          recreateOversizedItem: vi.fn().mockResolvedValue('item-new'),
        },
      }

      apiClient = {}

      initialize = mockContextInitialize
      setOnlineState = mockContextSetOnlineState
      shutdown = mockContextShutdown
      retrySave = mockContextRetrySave
      rewrapDeviceKey = vi.fn().mockResolvedValue(undefined)
      markRestored = vi.fn().mockResolvedValue(undefined)
      onKeyringUpdated = vi.fn()
    }
  })
})

describe('SyncWorker session', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIndexManagerListItemIds.mockResolvedValue([])
    mockContextInitialize.mockResolvedValue(undefined)
    mockContextShutdown.mockResolvedValue(undefined)
  })

  it.each([
    { state: 'while the first session starts', isReady: false },
    { state: 'once the first session is ready', isReady: true },
  ])('refuses a second initRepo $state, leaving the first session running', async ({ isReady }) => {
    const worker = new SyncWorker(workerConfig)
    const first = worker.initRepo('account-1', 'vault-key-1')
    if (isReady) await first

    await expect(worker.initRepo('account-2', 'vault-key-2')).rejects.toThrow('only one session')

    await first
    expect(mockContextInitialize).toHaveBeenCalledTimes(1)
    expect(mockContextShutdown).not.toHaveBeenCalled()
    await expect(worker.flushSync()).resolves.toBeUndefined()
  })

  it('refuses initRepo after a shutdown', async () => {
    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')
    await worker.shutdown()

    await expect(worker.initRepo('account-1', 'vault-key-1')).rejects.toThrow('only one session')
    expect(mockContextInitialize).toHaveBeenCalledTimes(1)
  })

  it('takes no more calls once another tab has taken over', async () => {
    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')
    const refresh = worker.requestAuthTokenRefresh()

    contextConfig(worker).onDisplaced?.()

    await expect(refresh).resolves.toBeNull()
    await expect(worker.flushSync()).rejects.toThrow('SyncWorker not initialized')
    // The context has already stopped, so late index updates mustn't bind listeners again
    contextConfig(worker).onIndexUpdated?.(['item-late' as ItemId])
    expect((worker as any).subscriptions.has('item-late')).toBe(false)
  })

  it('shuts down the context and takes no more calls after a shutdown', async () => {
    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')

    await worker.shutdown()

    expect(mockContextShutdown).toHaveBeenCalledTimes(1)
    await expect(worker.flushSync()).rejects.toThrow('SyncWorker not initialized')
  })

  it('delegates initialize to SyncWorkerContext.initialize', async () => {
    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')
    expect(mockContextInitialize).toHaveBeenCalledTimes(1)
  })

})

/** The settings the worker gave its context, whose callbacks tests call as the context would */
function contextConfig(worker: SyncWorker): SyncWorkerContextConfig {
  return ((worker as any)._context as { config: SyncWorkerContextConfig }).config
}

/** Replaces an item's handle, as the context's doc store does */
function replaceHandle(worker: SyncWorker, itemId: string, handle: unknown): void {
  contextConfig(worker).onDocHandleReplaced?.(itemId as ItemId, handle as DocHandle<RepoDoc>)
}

describe('SyncWorker handle replacement / change listener rebinding', () => {
  it('rebinds change listener from old handle to new handle when the handle is replaced', async () => {
    const handleAChangeListeners: Array<() => void> = []
    const handleA = {
      documentId: 'doc-item-1',
      on: vi.fn().mockImplementation((event: string, fn: () => void) => {
        if (event === 'change') handleAChangeListeners.push(fn)
      }),
      off: vi.fn(),
      doc: vi.fn().mockReturnValue({ id: 'item-1', name: 'Original Item' }),
    }

    mockRepoFind.mockResolvedValue(handleA)

    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')

    const clientEvents: any[] = []
    ;(worker as any).clientEventHub.subscribe((evt: any) => {
      clientEvents.push(evt)
    })

    // Subscribe to item-1
    ;(worker as any).subscriptions.subscribe(['item-1' as any])
    await Promise.resolve()

    expect(handleA.on).toHaveBeenCalledWith('change', expect.any(Function))
    expect(clientEvents).toContainEqual({
      type: 'itemUpdated',
      id: 'item-1',
      item: expect.objectContaining({ id: 'item-1', name: 'Original Item' }),
    })

    // Now document handle is replaced (e.g. via seedImportedDocument or compactDocument)
    const handleBChangeListeners: Array<() => void> = []
    const handleB = {
      documentId: 'doc-item-1',
      on: vi.fn().mockImplementation((event: string, fn: () => void) => {
        if (event === 'change') handleBChangeListeners.push(fn)
      }),
      off: vi.fn(),
      doc: vi.fn().mockReturnValue({ id: 'item-1', name: 'Compacted / Seeded Item' }),
    }

    clientEvents.length = 0

    replaceHandle(worker, 'item-1', handleB)

    // 1. Old handle listener must be unbound with the exact registered reference
    const registeredListenerA = (handleA.on as any).mock.calls[0][1]
    expect(handleA.off).toHaveBeenCalledWith('change', registeredListenerA)

    // 2. New handle listener must be bound
    expect(handleB.on).toHaveBeenCalledWith('change', expect.any(Function))

    // 3. Exactly one immediate snapshot must be emitted for the new handle
    expect(handleB.on).toHaveBeenCalledTimes(1)
    expect(clientEvents.filter(evt => evt.type === 'itemUpdated')).toEqual([{
      type: 'itemUpdated',
      id: 'item-1',
      item: expect.objectContaining({ id: 'item-1', name: 'Compacted / Seeded Item' }),
    }])

    // 4. Subsequent changes on handleB must trigger the listener and emit itemUpdated
    clientEvents.length = 0
    handleB.doc.mockReturnValue({ id: 'item-1', name: 'Subsequent Edit on New Handle' })
    handleBChangeListeners[0]()

    expect(clientEvents).toContainEqual({
      type: 'itemUpdated',
      id: 'item-1',
      item: expect.objectContaining({ id: 'item-1', name: 'Subsequent Edit on New Handle' }),
    })
  })

  it('does not bind listener when the handle of an unsubscribed item is replaced', async () => {
    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')

    const handle = {
      documentId: 'doc-item-unsub',
      on: vi.fn(),
      off: vi.fn(),
      doc: vi.fn().mockReturnValue({ id: 'item-unsub', name: 'Unsubscribed Item' }),
    }

    replaceHandle(worker, 'item-unsub', handle)

    expect(handle.on).not.toHaveBeenCalled()
  })

  it('routes settings document changes to accountSettings instead of the item stream', async () => {
    const handle = {
      documentId: 'doc-settings',
      on: vi.fn(),
      off: vi.fn(),
      doc: vi.fn().mockReturnValue({ prayerGoal: 4 }),
    }
    mockRepoFind.mockResolvedValue(handle)
    mockAccountSettingsHandleSettingsDoc.mockClear()
    mockIndexManagerAddItemIds.mockClear()

    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')
    const clientEvents: any[] = []
    ;(worker as any).clientEventHub.subscribe((evt: any) => clientEvents.push(evt))

    ;(worker as any).subscriptions.subscribe(['settings-test-account' as any])
    await Promise.resolve()

    expect(mockAccountSettingsHandleSettingsDoc).toHaveBeenCalledWith({ prayerGoal: 4 })
    expect(clientEvents.filter(evt => evt.type === 'itemUpdated')).toEqual([])
    expect(mockIndexManagerAddItemIds).not.toHaveBeenCalled()
  })

  it('keeps the settings document out of the initial index sent to the app but still subscribes to it', async () => {
    const handle = { documentId: 'doc', on: vi.fn(), off: vi.fn(), doc: vi.fn().mockReturnValue(null) }
    mockRepoFind.mockResolvedValue(handle)
    mockIndexManagerListItemIds.mockResolvedValueOnce(['item-1', 'settings-test-account'])

    const worker = new SyncWorker(workerConfig)
    const clientEvents: any[] = []
    ;(worker as any).clientEventHub.subscribe((evt: any) => clientEvents.push(evt))
    await worker.initRepo('account-1', 'vault-key-1')

    expect(clientEvents).toContainEqual({ type: 'indexUpdated', itemIds: ['item-1'] })
    expect((worker as any).subscriptions.has('settings-test-account')).toBe(true)
  })

  it('unsubscribes and detaches the exact registered listener reference when an item is deleted', async () => {
    let changeCallback: (() => void) | undefined
    const handle = {
      documentId: 'doc-item-3',
      on: vi.fn().mockImplementation((event: string, fn: () => void) => {
        if (event === 'change') changeCallback = fn
      }),
      off: vi.fn(),
      doc: vi.fn().mockReturnValue({ id: 'item-3', name: 'Item 3' }),
    }
    mockRepoFind.mockResolvedValue(handle)

    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')

    ;(worker as any).subscriptions.subscribe(['item-3' as any])
    await Promise.resolve()

    expect(handle.on).toHaveBeenCalledWith('change', expect.any(Function))
    const registeredListener = (handle.on as any).mock.calls[0][1]

    handle.doc.mockReturnValue({ id: 'item-3', name: 'Item 3', deleted: true })
    changeCallback?.()

    expect(handle.off).toHaveBeenCalledWith('change', registeredListener)
  })

  it('detaches the exact registered listener reference for all handles on shutdown', async () => {
    const handle = {
      documentId: 'doc-item-4',
      on: vi.fn(),
      off: vi.fn(),
      doc: vi.fn().mockReturnValue({ id: 'item-4', name: 'Item 4' }),
    }
    mockRepoFind.mockResolvedValue(handle)

    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')

    ;(worker as any).subscriptions.subscribe(['item-4' as any])
    await Promise.resolve()

    const registeredListener = (handle.on as any).mock.calls[0][1]

    await worker.shutdown()

    expect(handle.off).toHaveBeenCalledWith('change', registeredListener)
  })

})

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: any) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('SyncWorker quota status', () => {
  it('keeps a status set while the session starts, such as by a full disk', async () => {
    const worker = new SyncWorker(workerConfig)
    mockContextInitialize.mockImplementationOnce(async () => {
      (worker as any).clientEventHub.emit({ type: 'quotaExceeded', message: 'Storage limit reached' })
    })

    await worker.initRepo('account-1', 'vault-key-1')

    expect((worker as any)._context.statusManager.status).toBe('degraded')
  })

  it('updates quota status once per quotaExceeded / quotaResolved client event', async () => {
    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')
    const setQuotaExceeded = vi.spyOn((worker as any)._context.statusManager, 'setQuotaExceeded')

    ;(worker as any).clientEventHub.emit({ type: 'quotaExceeded', message: 'Storage limit reached' })
    expect(setQuotaExceeded.mock.calls).toEqual([[true]])

    ;(worker as any).clientEventHub.emit({ type: 'quotaResolved' })
    expect(setQuotaExceeded.mock.calls).toEqual([[true], [false]])
  })
})

describe('SyncWorker shutdown during initialization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIndexManagerListItemIds.mockResolvedValue([])
    mockContextShutdown.mockResolvedValue(undefined)
  })

  it('stops initRepo rather than starting the account session after a shutdown', async () => {
    const initDeferred = createDeferred<void>()
    mockContextInitialize.mockImplementation(() => initDeferred.promise)

    const worker = new SyncWorker(workerConfig)
    const initPromise = worker.initRepo('account-1', 'vault-key-1')
    await new Promise(resolve => setTimeout(resolve, 5))

    const shutdownPromise = worker.shutdown()
    initDeferred.resolve()

    await expect(initPromise).rejects.toThrow('shut down during initialization')
    await shutdownPromise
    expect(mockIndexManagerListItemIds).not.toHaveBeenCalled()
  })

  it('creates no context when shut down before there is one', async () => {
    const wasm = createDeferred<void>()
    vi.mocked(Automerge.initializeWasm).mockImplementationOnce(() => wasm.promise)
    const worker = new SyncWorker(workerConfig)
    const initPromise = worker.initRepo('account-1', 'vault-key-1')
    await vi.waitFor(() => expect(Automerge.initializeWasm).toHaveBeenCalled())

    await worker.shutdown()
    wasm.resolve()

    await expect(initPromise).rejects.toThrow('shut down during initialization')
    expect(mockContextInitialize).not.toHaveBeenCalled()
  })

  it.each(['initializes', 'lists its items'])('stops initRepo when another tab takes over while the context %s', async step => {
    const held = createDeferred<any>()
    const heldStep = step === 'initializes' ? mockContextInitialize : mockIndexManagerListItemIds
    mockContextInitialize.mockResolvedValue(undefined)
    heldStep.mockImplementationOnce(() => held.promise)
    const worker = new SyncWorker(workerConfig)
    const initPromise = worker.initRepo('account-1', 'vault-key-1')
    const queued = worker.flushSync()
    queued.catch(() => {})
    await vi.waitFor(() => expect(heldStep).toHaveBeenCalled())

    contextConfig(worker).onDisplaced?.()
    held.resolve(['item-1'])

    await expect(initPromise).rejects.toThrow('shut down during initialization')
    await expect(queued).rejects.toThrow('SyncWorker not initialized')
    expect((worker as any).subscriptions.has('item-1')).toBe(false)
  })

  it("doesn't leave an unhandled rejection when initRepo fails with nothing waiting", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    mockContextInitialize.mockRejectedValueOnce(new Error('Init failed'))
    try {
      const worker = new SyncWorker(workerConfig)
      await expect(worker.initRepo('account-1', 'vault-key-1')).rejects.toThrow('Init failed')
      await worker.shutdown()
      await new Promise(resolve => setTimeout(resolve, 10))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  })
})

describe('worker error reporting', () => {
  const dispatchError = () => {
    const event = new ErrorEvent('error', { message: 'Uncaught in a timer', cancelable: true })
    self.dispatchEvent(event)
    return event
  }

  beforeAll(() => {
    exposeSyncWorker(workerConfig)
  })

  it("lets an error reach the main thread while there's no event port to report it on", () => {
    expect(dispatchError().defaultPrevented).toBe(false)
  })

  it('reports an uncaught error and cancels it, so the main thread does not treat it as a crash', () => {
    const port = { postMessage: vi.fn() }
    self.dispatchEvent(new MessageEvent('message', { data: { type: 'EVENT_PORT', port } }))

    const event = dispatchError()

    expect(port.postMessage).toHaveBeenCalledWith({
      type: 'workerError',
      error: expect.objectContaining({ message: 'Uncaught in a timer' }),
    })
    expect(event.defaultPrevented).toBe(true)
  })
})

describe('SyncWorker readiness and queueing before initialization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIndexManagerListItemIds.mockResolvedValue([])
    mockContextInitialize.mockResolvedValue(undefined)
    mockContextShutdown.mockResolvedValue(undefined)
    mockItemOperationsMutateItem.mockResolvedValue(undefined)
    mockRecoveryManagerListRecoveryItems.mockResolvedValue([{ entryId: 'rec-1' }] as any)
  })

  it('queues API calls made while initRepo is in-flight and resolves them once init completes', async () => {
    const initDeferred = createDeferred<void>()
    mockContextInitialize.mockImplementation(() => initDeferred.promise)

    const worker = new SyncWorker(workerConfig)
    // Start initRepo without awaiting it yet
    const initPromise = worker.initRepo('account-1', 'vault-key-1')

    // Fire API calls while init is in-flight
    let mutateDone = false
    const mutatePromise = worker.mutateItem('item-1' as any, { name: 'Updated' }).then(() => {
      mutateDone = true
    })

    let recoveryItemsResult: any = null
    const recoveryPromise = worker.listRecoveryItems().then(items => {
      recoveryItemsResult = items
    })

    // Give microtasks a tick
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(mutateDone).toBe(false)
    expect(recoveryItemsResult).toBeNull()
    expect(mockItemOperationsMutateItem).not.toHaveBeenCalled()

    // Complete initRepo
    initDeferred.resolve()
    await initPromise
    await mutatePromise
    await recoveryPromise

    expect(mutateDone).toBe(true)
    expect(mockItemOperationsMutateItem).toHaveBeenCalledWith('item-1', { name: 'Updated' })
    expect(recoveryItemsResult).toEqual([{ entryId: 'rec-1' }])
  })

  it('answers pings before and during initRepo', async () => {
    const initDeferred = createDeferred<void>()
    mockContextInitialize.mockImplementation(() => initDeferred.promise)
    const worker = new SyncWorker(workerConfig)
    await expect(worker.ping()).resolves.toBeUndefined()

    let started = false
    const initPromise = worker.initRepo('account-1', 'vault-key-1').then(() => { started = true })
    await vi.waitFor(() => expect(mockContextInitialize).toHaveBeenCalled())

    await expect(worker.ping()).resolves.toBeUndefined()
    expect(started).toBe(false)

    initDeferred.resolve()
    await initPromise
  })

  it('queues API calls made before initRepo is even invoked', async () => {
    const worker = new SyncWorker(workerConfig)

    // Fire API call before initRepo is called
    let mutateDone = false
    const mutatePromise = worker.mutateItem('item-pre' as any, { name: 'PreInit' }).then(() => {
      mutateDone = true
    })

    await Promise.resolve()
    expect(mutateDone).toBe(false)
    expect(mockItemOperationsMutateItem).not.toHaveBeenCalled()

    // Now start and finish initRepo
    await worker.initRepo('account-1', 'vault-key-1')
    await mutatePromise

    expect(mutateDone).toBe(true)
    expect(mockItemOperationsMutateItem).toHaveBeenCalledWith('item-pre', { name: 'PreInit' })
  })

  it('queues setOnlineState while initRepo is in-flight and updates online state after ready', async () => {
    const initDeferred = createDeferred<void>()
    mockContextInitialize.mockImplementation(() => initDeferred.promise)

    const worker = new SyncWorker(workerConfig)
    const initPromise = worker.initRepo('account-1', 'vault-key-1')

    const onlinePromise = worker.setOnlineState(false)

    await new Promise(resolve => setTimeout(resolve, 5))
    expect(mockContextSetOnlineState).not.toHaveBeenCalled()

    initDeferred.resolve()
    await initPromise
    await onlinePromise

    expect(mockContextSetOnlineState).toHaveBeenCalledWith(false)
  })

  it('rejects queued API calls if initRepo fails', async () => {
    const initDeferred = createDeferred<void>()
    mockContextInitialize.mockImplementation(() => initDeferred.promise)

    const worker = new SyncWorker(workerConfig)
    const initPromise = worker.initRepo('account-1', 'vault-key-1')

    const mutatePromise = worker.mutateItem('item-1' as any, { name: 'Fail' })

    await new Promise(resolve => setTimeout(resolve, 5))
    initDeferred.reject(new Error('WASM initialization failed'))

    await expect(initPromise).rejects.toThrow('WASM initialization failed')
    await expect(mutatePromise).rejects.toThrow('WASM initialization failed')
  })

  it('rejects API calls invoked after shutdown', async () => {
    const worker = new SyncWorker(workerConfig)
    await worker.initRepo('account-1', 'vault-key-1')
    await worker.shutdown()

    await expect(worker.mutateItem('item-1' as any, {})).rejects.toThrow(
      'SyncWorker not initialized. Call initRepo first.'
    )
  })

  describe('Auth token refresh and progress events without Comlink proxies', () => {
    it('emits tokenRefreshNeeded and resolves when updateAuthToken is called', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      const eventSpy = vi.fn()
      ;(worker as any).clientEventHub.subscribe(eventSpy)

      // Start token refresh request
      const refreshPromise = worker.requestAuthTokenRefresh()
      expect(eventSpy).toHaveBeenCalledWith({ type: 'tokenRefreshNeeded' })

      // Call updateAuthToken to supply refreshed token
      await worker.updateAuthToken('new-session-token-xyz')
      const token = await refreshPromise

      expect(token).toBe('new-session-token-xyz')
      expect(getApiAuthToken()).toBe('new-session-token-xyz')
    })

    it('fails the refresh in flight as a network error when the main thread cannot reach the server', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      const first = worker.requestAuthTokenRefresh().catch(err => err)
      const second = worker.requestAuthTokenRefresh().catch(err => err)
      await worker.failAuthTokenRefresh()

      expect(classifySyncError(await first)).toMatchObject({ isAuth: false, isNetwork: true })
      expect(await second).toBe(await first)
    })

    it('fails a refresh the main thread never answers as a network error, as it does during startup', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      vi.useFakeTimers()
      try {
        const refresh = worker.requestAuthTokenRefresh().catch(err => err)
        await vi.advanceTimersByTimeAsync(SYNC_TIMEOUTS.tokenRefresh)

        expect(classifySyncError(await refresh)).toMatchObject({ isAuth: false, isNetwork: true })
      } finally {
        vi.useRealTimers()
      }
    })

    it('shares one main-thread round trip between concurrent refresh requests', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      const eventSpy = vi.fn()
      ;(worker as any).clientEventHub.subscribe(eventSpy)

      const first = worker.requestAuthTokenRefresh()
      const second = worker.requestAuthTokenRefresh()
      await worker.updateAuthToken('shared-token')

      expect(await first).toBe('shared-token')
      expect(await second).toBe('shared-token')
      expect(eventSpy.mock.calls.filter(([event]) => event.type === 'tokenRefreshNeeded')).toHaveLength(1)
    })

    it('forgets the session token at shutdown', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1', { authToken: 'session-token' })
      expect(getApiAuthToken()).toBe('session-token')

      await worker.shutdown()

      expect(getApiAuthToken()).toBe('')
    })

    it('emits reencryptProgress event during reencryptAllItems', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      const eventSpy = vi.fn()
      ;(worker as any).clientEventHub.subscribe(eventSpy)

      // Mock snapshotRewriter.request to invoke the onProgress callback it receives
      ;(worker as any)._context.services.snapshotRewriter.request.mockImplementationOnce(
        async ({ onProgress }: { onProgress: (done: number, total: number) => void }) => {
          onProgress(3, 10)
          onProgress(10, 10)
          return { succeeded: ['item-1'], failed: [] }
        }
      )

      await worker.reencryptAllItems({ belowKeyVersion: '2' })

      expect(eventSpy).toHaveBeenCalledWith({ type: 'reencryptProgress', done: 3, total: 10 })
      expect(eventSpy).toHaveBeenCalledWith({ type: 'reencryptProgress', done: 10, total: 10 })
    })

    it('re-wraps the device storage key once every item has been re-encrypted', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')
      const ctx = (worker as any)._context
      const order: string[] = []
      ctx.services.snapshotRewriter.request.mockImplementationOnce(async () => {
        order.push('items')
        return { succeeded: [], failed: [] }
      })
      ctx.rewrapDeviceKey.mockImplementationOnce(async () => {
        order.push('rewrap')
      })

      await worker.reencryptAllItems({ belowKeyVersion: '2' })

      expect(order).toEqual(['items', 'rewrap'])
    })

    it('delegates retryRecoveryItem to the item recovery service', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      await worker.retryRecoveryItem('item-1' as ItemId)

      expect((worker as any)._context.services.itemRecoveryService.retryRecoveryItem).toHaveBeenCalledWith('item-1')
    })

    it('delegates recreateOversizedItem to the item recovery service', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      const newItemId = await worker.recreateOversizedItem('item-old' as ItemId)

      expect(newItemId).toBe('item-new')
      expect((worker as any)._context.services.itemRecoveryService.recreateOversizedItem).toHaveBeenCalledWith('item-old')
    })

    it('delegates flushSync to orchestrator.flush and returns a Promise<void>', async () => {
      const worker = new SyncWorker(workerConfig)
      await worker.initRepo('account-1', 'vault-key-1')

      const result = worker.flushSync()
      expect(result).toBeInstanceOf(Promise)
      await result

      expect(mockOrchestratorFlush).toHaveBeenCalledTimes(1)
    })
  })
})
