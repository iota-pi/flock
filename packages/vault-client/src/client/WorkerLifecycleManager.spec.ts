import type { Mock } from 'vitest'
import { WorkerClosedError, WorkerLifecycleManager, type WorkerLifecycleCallbacks } from './WorkerLifecycleManager'
import type { ItemId } from '@vault/shared'
import { INIT_RETRY_DELAYS, MAX_INIT_RETRIES } from './workerLifecycleState'
import * as localDataCleanup from './localDataCleanup'
import * as vaultModule from '../keys/vault'
import * as sessionModule from '../keys/session'
import * as storedMetadataModule from '../keys/storedMetadata'
import { spyOnExports } from '../../test/moduleMocks'
import * as comlinkModule from 'comlink'
import { ActiveTabTakenError, activeTabLockName } from '../shared/activeTab'
import { ActiveTabLock } from '../worker/ActiveTabLock'
import { installFakeLocks, type FakeLockManager } from '../../test/fakeLocks'

const mockSyncApi = {
  setOnlineState: vi.fn().mockResolvedValue(undefined),
  setVisibility: vi.fn().mockResolvedValue(undefined),
  initRepo: vi.fn().mockResolvedValue(undefined),
  updateAuthToken: vi.fn().mockResolvedValue(undefined),
  bootstrapItems: vi.fn().mockResolvedValue(undefined),
  shutdown: vi.fn().mockResolvedValue(undefined),
  mutateItem: vi.fn().mockResolvedValue(undefined),
  ping: vi.fn().mockResolvedValue(undefined),
}

/** Lets every pending promise callback run, for checking that something has not happened */
const flushPromises = () => new Promise(resolve => setTimeout(resolve, 0))

class MockWorker {
  url: string
  options: any
  terminate = vi.fn()
  postMessage = vi.fn()

  private listeners: Record<string, ((event: any) => void)[]> = {}

  addEventListener = vi.fn((event: string, handler: (event: any) => void) => {
    if (!this.listeners[event]) this.listeners[event] = []
    this.listeners[event].push(handler)
  })

  removeEventListener = vi.fn((event: string, handler: (event: any) => void) => {
    if (this.listeners[event]) {
      this.listeners[event] = this.listeners[event].filter(h => h !== handler)
    }
  })

  dispatchEvent = vi.fn((event: any) => {
    const handlers = this.listeners[event.type] || []
    handlers.forEach(h => h(event))
    return true
  })

  constructor(url: string, options: any) {
    this.url = url
    this.options = options
  }
}

beforeEach(() => {
  spyOnExports(comlinkModule, {
    wrap: vi.fn(() => mockSyncApi),
    proxy: vi.fn(cb => cb),
  })
  spyOnExports(vaultModule, {
    exportKeyringData: vi.fn().mockResolvedValue('test-key'),
  })
  spyOnExports(sessionModule, {
    handleSessionExpired: vi.fn().mockResolvedValue(undefined),
    getVaultSession: vi.fn().mockReturnValue(null),
  })
  spyOnExports(storedMetadataModule, {
  })
})

describe('WorkerLifecycleManager', () => {
  let callbacks: WorkerLifecycleCallbacks
  let manager: WorkerLifecycleManager
  let clearAccountLocalDataSpy: any
  /** The workers created so far, oldest first */
  let workers: MockWorker[]

  beforeEach(() => {
    vi.clearAllMocks()

    mockSyncApi.setOnlineState.mockResolvedValue(undefined)
    mockSyncApi.initRepo.mockResolvedValue(undefined)
    mockSyncApi.bootstrapItems.mockResolvedValue(undefined)
    mockSyncApi.shutdown.mockResolvedValue(undefined)
    mockSyncApi.ping.mockResolvedValue(undefined)

    clearAccountLocalDataSpy = vi.spyOn(localDataCleanup, 'clearAccountLocalData').mockResolvedValue(undefined)

    workers = []
    callbacks = {
      createWorker: () => {
        const worker = new MockWorker('vault.worker.js', { type: 'module' })
        workers.push(worker)
        return worker as unknown as Worker
      },
      onEvent: vi.fn(),
      onReady: vi.fn(),
      onShutdownCleanup: vi.fn(),
      onStatusChange: vi.fn(),
      onSyncWarning: vi.fn(),
      onFatalError: vi.fn(),
      onWorkerLoadFailed: vi.fn(),
      getAccountId: vi.fn().mockReturnValue('mock-account'),
    }

    manager = new WorkerLifecycleManager(callbacks)
  })

  afterEach(async () => {
    await manager.shutdown()
    vi.restoreAllMocks()
  })

  describe('Decoupling from Zustand (onStatusChange & callback events)', () => {
    it('notifies status change to connecting on init and invokes onReady on completion without touching Zustand', async () => {
      await manager.initialize('acc-test-1')

      expect(callbacks.onStatusChange).toHaveBeenCalledWith('connecting')
      expect(callbacks.onReady).toHaveBeenCalledTimes(1)
      expect(callbacks.onSyncWarning).toHaveBeenCalledWith(null)
      expect(manager.getSyncApi()).not.toBeNull()
      expect(manager.getCurrentAccountId()).toBe('acc-test-1')
    })

    it('notifies status change to offline on shutdown', async () => {
      await manager.initialize('acc-test-1')
      expect(callbacks.onStatusChange).toHaveBeenCalledWith('connecting')

      await manager.shutdown()
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('offline')
      expect(callbacks.onShutdownCleanup).toHaveBeenCalled()
      expect(manager.getSyncApi()).toBeNull()
      expect(manager.getCurrentAccountId()).toBeNull()
    })

    it('surfaces fatal error and offline status via callbacks when retries are exhausted', async () => {
      vi.useFakeTimers()
      mockSyncApi.initRepo.mockRejectedValue(new Error('Persistent init failure'))

      // Initial call rejects
      await expect(manager.initialize('acc-fail')).rejects.toThrow('Persistent init failure')

      // Advance through all 5 retry backoff intervals
      for (let i = 0; i < 5; i++) {
        expect(callbacks.onSyncWarning).toHaveBeenCalledWith(expect.stringContaining('Sync initialization failed. Retrying in'))
        await vi.runOnlyPendingTimersAsync()
      }

      expect(callbacks.onFatalError).toHaveBeenCalledWith('Unable to start sync. Please refresh the page.')
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('offline')
      expect(manager.getSyncApi()).toBeNull()
      await expect(manager.ensureReady()).rejects.toThrow('SyncBridge not initialized')

      vi.useRealTimers()
    })
  })

  describe('AbortController Initialization Cancellation', () => {
    it('aborts previous initialization when a new initialization starts concurrently', async () => {
      let resolveInit1: () => void = () => {}
      mockSyncApi.initRepo.mockImplementation((accountId: string) => {
        if (accountId === 'session-1') {
          return new Promise<void>(resolve => {
            resolveInit1 = resolve
          })
        }
        return Promise.resolve()
      })

      // Start session 1
      const session1Promise = manager.initialize('session-1')
      await new Promise(r => setTimeout(r, 10))

      // Start session 2 concurrently (should abort session 1)
      const session2Promise = manager.initialize('session-2')

      // Complete session 1's initRepo
      resolveInit1()
      await session1Promise
      await session2Promise

      // Session 2 should be the active account
      expect(manager.getCurrentAccountId()).toBe('session-2')
      expect(manager.getSyncApi()).not.toBeNull()
    })

    it('aborts in-flight initialization when shutdown is invoked', async () => {
      let resolveInit: () => void = () => {}
      mockSyncApi.initRepo.mockImplementation(() => new Promise<void>(resolve => {
        resolveInit = resolve
      }))

      const initPromise = manager.initialize('abort-account')
      await new Promise(r => setTimeout(r, 10))

      // Invoke shutdown while initRepo is in-flight
      const shutdownPromise = manager.shutdown()

      resolveInit()
      await initPromise
      await shutdownPromise

      expect(manager.getCurrentAccountId()).toBeNull()
      expect(manager.getSyncApi()).toBeNull()
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('offline')
    })

    it("shuts down a worker that is still initializing and doesn't wait for its calls to return", async () => {
      // As when the worker is terminated first
      mockSyncApi.bootstrapItems.mockImplementation(() => new Promise<void>(() => {}))

      const initPromise = manager.initialize('first-sync-account')
      await new Promise(r => setTimeout(r, 10))
      expect(mockSyncApi.bootstrapItems).toHaveBeenCalled()

      await manager.shutdown()
      await initPromise

      expect(mockSyncApi.shutdown).toHaveBeenCalledTimes(1)
      expect(manager.getSyncApi()).toBeNull()
      await expect(manager.ensureReady()).rejects.toThrow('SyncBridge not initialized')
    })

    it('cancels scheduled retry when new initialization is triggered', async () => {
      vi.useFakeTimers()
      mockSyncApi.initRepo.mockRejectedValueOnce(new Error('Fail first'))

      await expect(manager.initialize('account-retry-fail')).rejects.toThrow('Fail first')
      expect(callbacks.onSyncWarning).toHaveBeenCalledWith(expect.stringContaining('Retrying in'))

      // Switch account before retry timer elapses
      const newInitPromise = manager.initialize('account-new-success')
      await newInitPromise

      // Advance retry timer from first account
      await vi.runOnlyPendingTimersAsync()

      // The new account should remain active and not be clobbered
      expect(manager.getCurrentAccountId()).toBe('account-new-success')
      expect(mockSyncApi.initRepo).toHaveBeenLastCalledWith('account-new-success', 'test-key', { authToken: null })

      vi.useRealTimers()
    })

    it('logs initialization failure with [WorkerLifecycleManager] tag', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const initError = new Error('Init crash')
      mockSyncApi.initRepo.mockRejectedValueOnce(initError)

      await expect(manager.initialize('account-log-fail')).rejects.toThrow(initError)

      expect(errorSpy).toHaveBeenCalledWith(
        '[WorkerLifecycleManager] Failed to initialize SyncBridge:',
        initError
      )
      errorSpy.mockRestore()
    })
  })

  describe('starting and stopping workers', () => {
    it('initializes and configures the sync worker', async () => {
      vi.mocked(sessionModule.getVaultSession).mockReturnValueOnce('session-1')
      const initPromise = manager.initialize('test-account')
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('connecting')
      await initPromise

      expect(comlinkModule.wrap).toHaveBeenCalled()
      expect(mockSyncApi.setOnlineState).toHaveBeenCalled()
      expect(mockSyncApi.initRepo).toHaveBeenCalledWith(
        'test-account',
        'test-key',
        // The session goes to the worker in memory, so it can sync before updateAuthToken
        { authToken: 'session-1' },
      )
      expect(mockSyncApi.bootstrapItems).toHaveBeenCalled()
    })

    it('returns early and does not create a new worker if already initialized with the same account', async () => {
      await manager.initialize('test-account')
      expect(comlinkModule.wrap).toHaveBeenCalledTimes(1)

      // Call initialize again with the same account
      await manager.initialize('test-account')
      expect(comlinkModule.wrap).toHaveBeenCalledTimes(1)
    })

    it('terminates the active worker and initializes a new one when initialized with a different account', async () => {
      await manager.initialize('account-one')
      expect(comlinkModule.wrap).toHaveBeenCalledTimes(1)
      expect(workers[0].terminate).not.toHaveBeenCalled()

      // Call initialize again with a different account
      await manager.initialize('account-two')
      expect(workers[0].terminate).toHaveBeenCalledTimes(1)
      expect(comlinkModule.wrap).toHaveBeenCalledTimes(2)
      expect(workers[1].terminate).not.toHaveBeenCalled()
    })

    it('terminates the active worker and resets state on shutdown', async () => {
      await manager.initialize('test-account')
      expect(workers[0].terminate).not.toHaveBeenCalled()

      await manager.shutdown()
      expect(mockSyncApi.shutdown).toHaveBeenCalledTimes(1)
      expect(workers[0].terminate).toHaveBeenCalledTimes(1)
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('offline')

      // After shutdown, we should be able to initialize again (which spins up a new worker)
      await manager.initialize('test-account')
      expect(comlinkModule.wrap).toHaveBeenCalledTimes(2)
    })

    it('does not terminate a new worker if initialize() is called concurrently while shutdown() is awaiting worker shutdown', async () => {
      await manager.initialize('test-account')
      expect(workers).toHaveLength(1)

      let resolveShutdown: () => void = () => {}
      mockSyncApi.shutdown.mockImplementationOnce(() => new Promise<void>(resolve => {
        resolveShutdown = resolve
      }))

      const shutdownPromise = manager.shutdown()
      const initPromise = manager.initialize('test-account-2')

      resolveShutdown()
      await shutdownPromise
      await initPromise

      expect(workers[0].terminate).toHaveBeenCalledTimes(1)
      expect(workers[1].terminate).not.toHaveBeenCalled()
      expect(callbacks.onStatusChange).not.toHaveBeenLastCalledWith('offline')
    })

    it('resets initializationPromise when initialization is aborted due to concurrent account change', async () => {
      let resolveKeyring1: (val: string) => void = () => {}
      vi.mocked(vaultModule.exportKeyringData).mockImplementationOnce(
        () => new Promise<string>(resolve => { resolveKeyring1 = resolve }),
      )

      const init1 = manager.initialize('account-1')
      // The run takes the account over before it exports the keyring
      await vi.waitFor(() => expect(vaultModule.exportKeyringData).toHaveBeenCalledTimes(1))
      const init2 = manager.initialize('account-2')

      resolveKeyring1('test-key')
      await init1
      await init2

      // Should be successfully initialized with account-2, and ensureReady should not throw
      await expect(manager.ensureReady()).resolves.toBeDefined()
    })

    it('allows ensureReady to wait for initialization during re-initialization with a new account', async () => {
      await manager.initialize('account-one')

      let resolveInitRepo: () => void = () => {}
      mockSyncApi.initRepo.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveInitRepo = resolve
          }),
      )

      const initTwoPromise = manager.initialize('account-two')
      const ensureReadyPromise = manager.ensureReady()

      // ensureReady should be pending and not throw prematurely
      let ready = false
      void ensureReadyPromise.then(() => {
        ready = true
      })

      await flushPromises()
      expect(ready).toBe(false)

      resolveInitRepo()
      await initTwoPromise
      await ensureReadyPromise
      expect(ready).toBe(true)
    })

    it('safely handles concurrent initialize calls for different accounts without destroying the newer promise', async () => {
      let resolveKeyringA: (val: string) => void = () => {}
      let resolveKeyringB: (val: string) => void = () => {}

      vi.mocked(vaultModule.exportKeyringData)
        .mockImplementationOnce(() => new Promise<string>(resolve => { resolveKeyringA = resolve }))
        .mockImplementationOnce(() => new Promise<string>(resolve => { resolveKeyringB = resolve }))

      const initAPromise = manager.initialize('account-A')
      await vi.waitFor(() => expect(vaultModule.exportKeyringData).toHaveBeenCalledTimes(1))
      const initBPromise = manager.initialize('account-B')
      await vi.waitFor(() => expect(vaultModule.exportKeyringData).toHaveBeenCalledTimes(2))

      const ensureReadyPromise = manager.ensureReady()

      let ready = false
      void ensureReadyPromise.then(() => {
        ready = true
      })

      // Release A's keyring -> A discovers account changed to B and aborts
      resolveKeyringA('key-a')
      await initAPromise

      // ensureReady should still be pending on B
      await flushPromises()
      expect(ready).toBe(false)

      // Release B's keyring -> B finishes
      resolveKeyringB('key-b')
      await initBPromise
      await ensureReadyPromise
      expect(ready).toBe(true)
    })

    it('schedules retry with backoff on initialization failure and queues ensureReady callers', async () => {
      vi.useFakeTimers()
      mockSyncApi.initRepo.mockRejectedValueOnce(new Error('initRepo failed transiently'))

      const initPromise = manager.initialize('retry-account')
      await expect(initPromise).rejects.toThrow('initRepo failed transiently')

      // Warning is set
      expect(callbacks.onSyncWarning).toHaveBeenLastCalledWith('Sync initialization failed. Retrying in 2s...')

      // ensureReady callers wait on the retry
      let ready = false
      const ensureReadyPromise = manager.ensureReady().then(() => {
        ready = true
      })

      // Advance 1s - still waiting
      await vi.advanceTimersByTimeAsync(1000)
      expect(ready).toBe(false)

      // Advance remaining 1000ms - retry runs and succeeds
      await vi.advanceTimersByTimeAsync(1000)
      await ensureReadyPromise
      expect(ready).toBe(true)
      expect(mockSyncApi.initRepo).toHaveBeenCalledTimes(2)
      expect(callbacks.onSyncWarning).toHaveBeenLastCalledWith(null)

      vi.useRealTimers()
    })
  })

  describe('workers that fail while starting', () => {
    /** What a worker fires when its script can't be loaded: a plain event with no error or message */
    const loadFailure = () => new Event('error')
    const neverAnswers = () => new Promise<void>(() => {})

    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    /** Starts a worker that never answers, and lets the start get as far as waiting for it */
    const startUnansweredWorker = async () => {
      mockSyncApi.initRepo.mockImplementationOnce(neverAnswers)
      const initPromise = manager.initialize('test-account')
      initPromise.catch(() => {})
      await vi.advanceTimersByTimeAsync(0)
      expect(workers).toHaveLength(1)
      return { initPromise }
    }

    it.each([
      ['error', loadFailure, "The sync worker's script could not be loaded"],
      ['messageerror', () => new MessageEvent('messageerror'), 'Could not read a message from the sync worker'],
    ])('terminates a worker that fires %s before answering, and recovers if the next one starts', async (_, event, message) => {
      const { initPromise } = await startUnansweredWorker()
      const ensureReadyPromise = manager.ensureReady()

      workers[0].dispatchEvent(event())
      await vi.advanceTimersByTimeAsync(0)

      expect(workers[0].terminate).toHaveBeenCalledTimes(1)
      expect(callbacks.onSyncWarning).toHaveBeenLastCalledWith('Sync initialization failed. Retrying in 2s...')
      await expect(initPromise).rejects.toThrow(message)

      await vi.advanceTimersByTimeAsync(2000)

      expect(workers).toHaveLength(2)
      expect(workers[1].terminate).not.toHaveBeenCalled()
      await expect(ensureReadyPromise).resolves.toBe(manager.getSyncApi())
      expect(callbacks.onSyncWarning).toHaveBeenLastCalledWith(null)
      expect(callbacks.onFatalError).not.toHaveBeenCalled()
    })

    /** Makes every worker from now on fire `event()` shortly after it's created, and never answer */
    const failEveryWorker = (event: () => Event) => {
      const createWorker = callbacks.createWorker
      callbacks.createWorker = () => {
        const worker = createWorker()
        setTimeout(() => worker.dispatchEvent(event()), 100)
        return worker
      }
      mockSyncApi.initRepo.mockImplementation(neverAnswers)
    }

    /** Lets the worker that was just created, or is due after `delay`, fail */
    const runAttempt = (delay = 0) => vi.advanceTimersByTimeAsync(delay + 100)

    it('gives up with a fatal error once every retry has failed to load', async () => {
      failEveryWorker(loadFailure)

      const callers = Promise.allSettled([manager.initialize('test-account'), manager.ensureReady()])
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

      expect(workers).toHaveLength(MAX_INIT_RETRIES + 1)
      workers.forEach(worker => expect(worker.terminate).toHaveBeenCalledTimes(1))
      expect(callbacks.onFatalError).toHaveBeenCalledTimes(1)
      expect(callbacks.onFatalError).toHaveBeenCalledWith('Unable to start sync. Please refresh the page.')
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('offline')
      expect(await callers).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ name: 'WorkerLoadError', message: "The sync worker's script could not be loaded" }) },
        { status: 'rejected', reason: new Error('SyncBridge not initialized') },
      ])
    })

    it('tells the app once the script has failed to load twice in a row, and after each later failure', async () => {
      failEveryWorker(loadFailure)
      manager.initialize('test-account').catch(() => {})

      await runAttempt()
      expect(workers).toHaveLength(1)
      expect(callbacks.onWorkerLoadFailed).not.toHaveBeenCalled()

      await runAttempt(INIT_RETRY_DELAYS[0])
      expect(workers).toHaveLength(2)
      expect(callbacks.onWorkerLoadFailed).toHaveBeenCalledTimes(1)

      await runAttempt(INIT_RETRY_DELAYS[1])
      expect(callbacks.onWorkerLoadFailed).toHaveBeenCalledTimes(2)
    })

    it("doesn't count failed loads while offline", async () => {
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      failEveryWorker(loadFailure)
      manager.initialize('test-account').catch(() => {})

      await runAttempt()
      await runAttempt(INIT_RETRY_DELAYS[0])
      onLine.mockReturnValue(true)
      await runAttempt(INIT_RETRY_DELAYS[1])
      expect(workers).toHaveLength(3)
      expect(callbacks.onWorkerLoadFailed).not.toHaveBeenCalled()

      await runAttempt(INIT_RETRY_DELAYS[2])
      expect(callbacks.onWorkerLoadFailed).toHaveBeenCalledTimes(1)
    })

    it("doesn't take an uncaught error for a failed load", async () => {
      failEveryWorker(() => new ErrorEvent('error', { message: 'Uncaught Error: broken' }))
      const initPromise = manager.initialize('test-account')
      initPromise.catch(() => {})

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

      await expect(initPromise).rejects.toThrow('Uncaught Error: broken')
      expect(workers).toHaveLength(MAX_INIT_RETRIES + 1)
      expect(callbacks.onFatalError).toHaveBeenCalledTimes(1)
      expect(callbacks.onWorkerLoadFailed).not.toHaveBeenCalled()
    })

    it('leaves an error from a worker that has started to the crash handling', async () => {
      await manager.initialize('test-account')

      workers[0].dispatchEvent(new ErrorEvent('error', { message: 'crash' }))
      await vi.advanceTimersByTimeAsync(0)

      const warnings = vi.mocked(callbacks.onSyncWarning!).mock.calls.map(([warning]) => warning)
      expect(warnings.filter(Boolean)).toEqual(['Sync connection lost. Reconnecting...'])
      await vi.advanceTimersByTimeAsync(60000)
      expect(workers).toHaveLength(2)
      expect(callbacks.onFatalError).not.toHaveBeenCalled()
    })

    it('gives up quietly when a worker errors after a shutdown superseded its start', async () => {
      const { initPromise } = await startUnansweredWorker()

      const shutdownPromise = manager.shutdown()
      workers[0].dispatchEvent(loadFailure())
      await shutdownPromise
      await expect(initPromise).resolves.toBeUndefined()

      await vi.advanceTimersByTimeAsync(60000)
      expect(workers).toHaveLength(1)
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('offline')
    })
  })

  describe('the API, over a real Comlink connection', () => {
    let channel: MessageChannel
    let mutateItem: Mock<(id: string) => Promise<void>>

    beforeEach(async () => {
      const comlink = await vi.importActual<typeof comlinkModule>('comlink')
      channel = new MessageChannel()
      mutateItem = vi.fn(async () => {})
      comlink.expose({ ...mockSyncApi, mutateItem }, channel.port2)
      vi.mocked(comlinkModule.wrap).mockImplementation(() => comlink.wrap(channel.port1))
      await manager.initialize('mock-account')
    })

    afterEach(() => {
      channel.port1.close()
      channel.port2.close()
    })

    it('passes on what the worker answers, and is not taken for a promise when awaited', async () => {
      const api = await manager.ensureReady()

      await expect(api.mutateItem('item-1' as ItemId, {})).resolves.toBeUndefined()
      expect(mutateItem).toHaveBeenCalledExactlyOnceWith('item-1', {})

      mutateItem.mockRejectedValueOnce(new Error('from the worker'))
      await expect(api.mutateItem('item-1' as ItemId, {})).rejects.toThrow('from the worker')
    })

    it('rejects a call the worker had not answered when it closed, and any made after that', async () => {
      const api = await manager.ensureReady()
      mutateItem.mockImplementationOnce(() => new Promise(() => {}))
      const inFlight = api.mutateItem('item-1' as ItemId, {}).catch((error: unknown) => error)
      await vi.waitFor(() => expect(mutateItem).toHaveBeenCalledTimes(1))

      await manager.shutdown()

      await expect(inFlight).resolves.toBeInstanceOf(WorkerClosedError)
      const post = vi.spyOn(channel.port1, 'postMessage')
      await expect(api.mutateItem('item-1' as ItemId, {})).rejects.toThrow(WorkerClosedError)
      expect(post).not.toHaveBeenCalled()
    })
  })

  describe('worker crashes', () => {
    it('attempts to restart the worker and dispatches to window if worker error event is triggered', async () => {
      vi.useFakeTimers()
      const windowDispatchSpy = vi.spyOn(window, 'dispatchEvent')
      await manager.initialize('test-account')
      expect(workers).toHaveLength(1)

      // Trigger the error event
      workers[0].dispatchEvent(new ErrorEvent('error', { message: 'WASM crash' }))

      // Expect window error event dispatched
      expect(windowDispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'WASM crash' }),
      )

      // Expect status to be connecting, and reconnect warning set
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('connecting')
      expect(callbacks.onSyncWarning).toHaveBeenLastCalledWith('Sync connection lost. Reconnecting...')

      // Fast-forward 1000ms for the restart timer
      await vi.advanceTimersByTimeAsync(1000)

      expect(workers).toHaveLength(2)
      expect(mockSyncApi.initRepo).toHaveBeenLastCalledWith('test-account', 'test-key', { authToken: null })
      expect(manager.getSyncApi()).not.toBeNull()
      windowDispatchSpy.mockRestore()
      vi.useRealTimers()
    })

    it('detects a hung worker via heartbeat and restarts it', async () => {
      vi.useFakeTimers()
      mockSyncApi.ping.mockImplementation(() => new Promise<void>(() => {}))

      await manager.initialize('test-account')

      // Move time forward by first timeout: HEARTBEAT_INTERVAL (15s) + HEARTBEAT_TIMEOUT (30s) = 45s
      await vi.advanceTimersByTimeAsync(45000)
      expect(callbacks.onSyncWarning).toHaveBeenLastCalledWith('Sync connection is slow. Checking...')

      // Move time forward by second timeout: HEARTBEAT_INTERVAL (15s) + HEARTBEAT_TIMEOUT (30s) = 45s -> total 90s
      await vi.advanceTimersByTimeAsync(45000)

      // The crash lands partway through that window, so the restart may already have run
      expect(callbacks.onStatusChange).toHaveBeenCalledWith('connecting')
      expect(callbacks.onSyncWarning).toHaveBeenCalledWith('Sync connection lost. Reconnecting...')

      // Fast-forward another 1000ms for the restart timer
      await vi.advanceTimersByTimeAsync(1000)
      expect(workers).toHaveLength(2)
      expect(workers[0].terminate).toHaveBeenCalledTimes(1)
      expect(manager.getSyncApi()).not.toBeNull()

      vi.useRealTimers()
    })

    it('counts hung workers in a row, starting again once one answers a ping, and halts at 5', async () => {
      vi.useFakeTimers()
      const hang = () => mockSyncApi.ping.mockImplementation(() => new Promise<void>(() => {}))
      /** Long enough to confirm a hang (two missed pings) and restart the worker */
      const waitForRestart = async () => {
        const count = workers.length
        for (let s = 0; s < 100 && workers.length === count; s += 1) await vi.advanceTimersByTimeAsync(1000)
        expect(workers).toHaveLength(count + 1)
      }
      hang()
      await manager.initialize('test-account')
      for (let i = 0; i < 4; i += 1) await waitForRestart()

      mockSyncApi.ping.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(20000)
      hang()
      for (let i = 0; i < 4; i += 1) await waitForRestart()
      expect(callbacks.onFatalError).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(100000)
      expect(callbacks.onFatalError).toHaveBeenCalledExactlyOnceWith(
        'Sync worker became unresponsive repeatedly. Please refresh the page to try again.',
      )
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('dead')
      expect(workers).toHaveLength(9)
      workers.forEach(worker => expect(worker.terminate).toHaveBeenCalledTimes(1))

      vi.useRealTimers()
    })

    it('starts again on the next initialize after halting, with the counts reset', async () => {
      vi.useFakeTimers()
      const crash = async () => {
        workers.at(-1)!.dispatchEvent(new ErrorEvent('error', { message: 'crash' }))
        await vi.advanceTimersByTimeAsync(1000)
      }
      await manager.initialize('test-account')
      for (let i = 0; i < 3; i += 1) await crash()
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('dead')
      expect(manager.getSyncApi()).toBeNull()

      await manager.initialize('test-account')
      expect(manager.getSyncApi()).not.toBeNull()
      await crash()
      expect(workers).toHaveLength(5)
      expect(callbacks.onFatalError).toHaveBeenCalledTimes(1)

      vi.useRealTimers()
    })

    it('starts again on the next initialize after giving up on failed starts, with the counts reset', async () => {
      vi.useFakeTimers()
      mockSyncApi.initRepo.mockRejectedValue(new Error('broken'))
      manager.initialize('test-account').catch(() => {})
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(callbacks.onFatalError).toHaveBeenCalledTimes(1)
      expect(workers).toHaveLength(MAX_INIT_RETRIES + 1)

      manager.initialize('test-account').catch(() => {})
      await vi.advanceTimersByTimeAsync(0)
      expect(callbacks.onSyncWarning).toHaveBeenLastCalledWith('Sync initialization failed. Retrying in 2s...')
      mockSyncApi.initRepo.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(2000)
      expect(manager.getSyncApi()).not.toBeNull()

      vi.useRealTimers()
    })

    it('halts auto-restart and sets a fatal error after 3 consecutive crashes', async () => {
      vi.useFakeTimers()
      await manager.initialize('test-account')

      // First crash
      workers.at(-1)!.dispatchEvent(new ErrorEvent('error', { message: 'crash 1' }))
      await vi.advanceTimersByTimeAsync(1000) // triggers restart
      expect(workers).toHaveLength(2)

      // Second crash
      workers.at(-1)!.dispatchEvent(new ErrorEvent('error', { message: 'crash 2' }))
      await vi.advanceTimersByTimeAsync(1000) // triggers restart
      expect(workers).toHaveLength(3)

      // Third crash
      workers.at(-1)!.dispatchEvent(new ErrorEvent('error', { message: 'crash 3' }))

      // No more restarts. Fatal error should be set.
      expect(callbacks.onFatalError).toHaveBeenCalledWith('Sync worker crashed repeatedly. Please refresh the page to try again.')
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('dead')
      await vi.advanceTimersByTimeAsync(1000)
      expect(workers).toHaveLength(3) // no restart
      await expect(manager.ensureReady()).rejects.toThrow('SyncBridge not initialized')

      vi.useRealTimers()
    })

    it('queues mutations during worker crash and applies them after restart', async () => {
      vi.useFakeTimers()
      await manager.initialize('test-account')
      expect(workers).toHaveLength(1)

      // Crash the worker
      workers[0].dispatchEvent(new ErrorEvent('error', { message: 'crash' }))

      // Issue mutation during restart gap
      let mutationResolved = false
      const mutatePromise = manager.ensureReady()
        .then(api => api.mutateItem('item-1' as ItemId, { name: 'queued' }))
        .then(() => {
          mutationResolved = true
        })

      // Advance 500ms (still within 1000ms restart gap)
      await vi.advanceTimersByTimeAsync(500)
      expect(mutationResolved).toBe(false)

      // Advance remaining 500ms to trigger auto-restart
      await vi.advanceTimersByTimeAsync(500)
      await mutatePromise

      expect(mutationResolved).toBe(true)
      expect(mockSyncApi.mutateItem).toHaveBeenCalledWith('item-1', { name: 'queued' })

      vi.useRealTimers()
    })
  })

  describe('the event port', () => {
    const originalMessageChannel = globalThis.MessageChannel
    /** The `close` spy of each channel's `port1`, oldest first. Each session opens one. */
    let channelCloseSpies: ReturnType<typeof vi.fn>[]

    beforeEach(() => {
      channelCloseSpies = []
      class MockMessageChannel {
        port1 = {
          onmessage: null,
          start: vi.fn(),
          close: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          postMessage: vi.fn(),
        }

        port2 = {
          start: vi.fn(),
          close: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          postMessage: vi.fn(),
        }

        constructor() {
          channelCloseSpies.push(this.port1.close)
        }
      }
      globalThis.MessageChannel = MockMessageChannel as any
    })

    afterEach(() => {
      globalThis.MessageChannel = originalMessageChannel
    })

    it('closes the event port on worker crash', async () => {
      await manager.initialize('test-account')
      expect(workers).toHaveLength(1)
      expect(channelCloseSpies.length).toBe(1)
      channelCloseSpies.forEach(spy => expect(spy).not.toHaveBeenCalled())

      // Trigger worker crash error
      workers[0].dispatchEvent(new ErrorEvent('error', { message: 'crash' }))

      channelCloseSpies.forEach(spy => expect(spy).toHaveBeenCalledTimes(1))
    })

    it('closes the event port when initialization is aborted', async () => {
      let init1ResolveRepo: () => void = () => {}
      mockSyncApi.initRepo.mockImplementation((accountId: string) => {
        if (accountId === 'account-1') {
          return new Promise<void>(resolve => {
            init1ResolveRepo = resolve
          })
        }
        return Promise.resolve()
      })

      const init1Promise = manager.initialize('account-1')

      // Session 1's channel has been created
      await vi.waitFor(() => expect(channelCloseSpies.length).toBe(1))
      expect(channelCloseSpies[0]).not.toHaveBeenCalled()

      // Concurrently start session 2, which supersedes session 1
      const init2Promise = manager.initialize('account-2')
      await vi.waitFor(() => expect(channelCloseSpies.length).toBe(2))

      // Now complete initRepo for account-1 so it reaches the abort check
      init1ResolveRepo()
      await init1Promise
      await init2Promise

      // Session 1's port must be closed because initialization aborted
      expect(channelCloseSpies[0]).toHaveBeenCalled()

      // Session 2's port must remain open
      expect(channelCloseSpies.length).toBe(2)
      expect(channelCloseSpies[1]).not.toHaveBeenCalled()
    })

    it("does not close a newer session's port when a superseded initialization fails", async () => {
      let init1RejectRepo: (err: Error) => void = () => {}
      mockSyncApi.initRepo.mockImplementation((accountId: string) => {
        if (accountId === 'account-fail') {
          return new Promise<void>((_, reject) => {
            init1RejectRepo = reject
          })
        }
        return Promise.resolve()
      })

      const init1Promise = manager.initialize('account-fail')

      // Session 1 has created its channel
      await vi.waitFor(() => expect(channelCloseSpies.length).toBe(1))

      // Session 2 starts and initializes successfully with account-success
      await manager.initialize('account-success')

      // Session 2 created its own channel
      expect(channelCloseSpies.length).toBe(2)
      expect(channelCloseSpies[1]).not.toHaveBeenCalled()

      // Session 2 superseded session 1 and shut its worker down, so session 1 gives up quietly,
      // even when its initRepo fails later
      await expect(init1Promise).resolves.toBeUndefined()
      init1RejectRepo(new Error('Init 1 failed'))

      // Session 1's own port should be closed
      await vi.waitFor(() => expect(channelCloseSpies[0]).toHaveBeenCalled())

      // Session 2's port must NOT have been closed by session 1
      expect(channelCloseSpies[1]).not.toHaveBeenCalled()

      // And ensureReady should succeed because session 2 is active
      await expect(manager.ensureReady()).resolves.toBeDefined()
    })
  })

  describe('clearing local data on shutdown', () => {
    it('does not clear the next account started after a shutdown that cleared local data', async () => {
      await manager.initialize('account-one')
      await manager.shutdown({ clearLocalData: true, accountId: 'account-one' })
      expect(clearAccountLocalDataSpy).toHaveBeenCalledWith('account-one')

      await manager.initialize('account-two')
      await manager.shutdown()

      expect(clearAccountLocalDataSpy).not.toHaveBeenCalledWith('account-two')
      expect(manager.isClearingLocalData('account-two')).toBe(false)
    })

    it('tracks pending shutdown clear per account without leaking ambient boolean', async () => {
      manager.requestClearOnShutdown('acc-preempt')
      expect(manager.isClearingLocalData('acc-preempt')).toBe(true)
      expect(manager.isClearingLocalData('other-acc')).toBe(false)

      await manager.shutdown({ accountId: 'acc-preempt' })

      expect(clearAccountLocalDataSpy).toHaveBeenCalledWith('acc-preempt')
      expect(manager.isClearingLocalData('acc-preempt')).toBe(false)
    })

    it('clears local data when shutdown({ clearLocalData: true }) is called after the worker is already shut down', async () => {
      await manager.initialize('test-account-cleared')
      // Simulate unmount shutdown without args
      await manager.shutdown()

      // Now explicit logout occurs when syncApi is null
      await expect(manager.shutdown({ clearLocalData: true, accountId: 'test-account-cleared' })).resolves.not.toThrow()
      expect(clearAccountLocalDataSpy).toHaveBeenCalledWith('test-account-cleared')
    })

    it('preserves clearLocalData instruction when concurrent shutdown() is followed by shutdown({ clearLocalData: true })', async () => {
      await manager.initialize('test-account-race-1')

      let resolveShutdown: () => void = () => {}
      mockSyncApi.shutdown.mockImplementationOnce(() => new Promise<void>(resolve => {
        resolveShutdown = resolve
      }))

      // Unmount starts shutdown without clearLocalData
      const unmountShutdown = manager.shutdown()

      // Logout thunk immediately calls shutdown with clearLocalData: true
      const logoutShutdown = manager.shutdown({ clearLocalData: true, accountId: 'test-account-race-1' })

      resolveShutdown()
      await unmountShutdown
      await logoutShutdown

      expect(clearAccountLocalDataSpy).toHaveBeenCalledWith('test-account-race-1')
      expect(manager.isClearingLocalData()).toBe(false)
    })

    it('preserves clearLocalData instruction when shutdown({ clearLocalData: true }) is followed by unmount shutdown()', async () => {
      await manager.initialize('test-account-race-2')

      let resolveShutdown: () => void = () => {}
      mockSyncApi.shutdown.mockImplementationOnce(() => new Promise<void>(resolve => {
        resolveShutdown = resolve
      }))

      // Logout thunk starts shutdown with clearLocalData: true
      const logoutShutdown = manager.shutdown({ clearLocalData: true, accountId: 'test-account-race-2' })

      // Unmount effect fires shutdown without args while logout is in-flight
      const unmountShutdown = manager.shutdown()

      resolveShutdown()
      await logoutShutdown
      await unmountShutdown

      expect(mockSyncApi.shutdown).toHaveBeenCalledWith(
        expect.objectContaining({ clearLocalData: true }),
      )
    })

    it('executes clearLocalData if requestClearOnShutdown was called before unmount shutdown', async () => {
      await manager.initialize('test-account-preempt')

      manager.requestClearOnShutdown('test-account-preempt')
      expect(manager.isClearingLocalData()).toBe(true)

      await manager.shutdown()

      expect(mockSyncApi.shutdown).toHaveBeenCalledWith(
        expect.objectContaining({ clearLocalData: true }),
      )
      expect(manager.isClearingLocalData()).toBe(false)
    })
  })

  describe('lifecycle guarantees', () => {
    it('keeps ensureReady waiting through a failed start until its retry succeeds', async () => {
      vi.useFakeTimers()
      let rejectInit: (error: Error) => void = () => {}
      mockSyncApi.initRepo.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectInit = reject }))

      const initPromise = manager.initialize('retry-account')
      initPromise.catch(() => {})
      let ready = false
      const ensureReadyPromise = manager.ensureReady().then(() => { ready = true })

      await vi.advanceTimersByTimeAsync(0)
      rejectInit(new Error('transient'))
      await expect(initPromise).rejects.toThrow('transient')
      await vi.advanceTimersByTimeAsync(0)
      expect(ready).toBe(false)

      await vi.advanceTimersByTimeAsync(2000)
      await ensureReadyPromise
      expect(ready).toBe(true)
      vi.useRealTimers()
    })

    it('never restarts a crashed worker once shut down', async () => {
      vi.useFakeTimers()
      await manager.initialize('test-account')
      workers[0].dispatchEvent(new ErrorEvent('error', { message: 'crash' }))

      const waiting = manager.ensureReady()
      await manager.shutdown()
      await expect(waiting).rejects.toThrow('SyncBridge not initialized')

      await vi.advanceTimersByTimeAsync(5000)
      expect(workers).toHaveLength(1)
      expect(manager.getCurrentAccountId()).toBeNull()
      vi.useRealTimers()
    })

    it('cancels a pending retry on shutdown', async () => {
      vi.useFakeTimers()
      mockSyncApi.initRepo.mockRejectedValueOnce(new Error('fail'))
      await expect(manager.initialize('retry-account')).rejects.toThrow('fail')

      await manager.shutdown()
      await vi.advanceTimersByTimeAsync(60000)
      expect(mockSyncApi.initRepo).toHaveBeenCalledTimes(1)
      expect(callbacks.onStatusChange).toHaveBeenLastCalledWith('offline')
      vi.useRealTimers()
    })

    it('starts a worker after waiting for a clear that failed', async () => {
      await manager.initialize('test-account')
      const clear = Promise.withResolvers<void>()
      clearAccountLocalDataSpy.mockReturnValueOnce(clear.promise)

      const shutdown = manager.shutdown({ clearLocalData: true, accountId: 'test-account' })
      await vi.waitFor(() => expect(clearAccountLocalDataSpy).toHaveBeenCalled())
      const start = manager.initialize('test-account')
      const ready = manager.ensureReady()
      const outcomes = Promise.allSettled([shutdown, start])
      await flushPromises()
      expect(workers).toHaveLength(1)

      clear.reject(new Error('database blocked'))

      expect(await outcomes).toEqual([
        { status: 'rejected', reason: new Error('database blocked') },
        { status: 'fulfilled', value: undefined },
      ])
      expect(workers).toHaveLength(2)
      await expect(ready).resolves.toBeDefined()
    })

    it('rule 5: closes the worker before clearing local data', async () => {
      await manager.initialize('test-account')
      const order: string[] = []
      mockSyncApi.shutdown.mockImplementationOnce(async () => { order.push('worker shutdown') })
      workers[0].terminate.mockImplementation(() => { order.push('terminate') })
      clearAccountLocalDataSpy.mockImplementation(async () => { order.push('clear') })

      await manager.shutdown({ clearLocalData: true })
      expect(order).toEqual(['worker shutdown', 'terminate', 'clear'])
    })
  })
  describe('one active tab', () => {
    let locks: FakeLockManager
    let restoreLocks: () => void

    beforeEach(() => {
      ({ locks, restore: restoreLocks } = installFakeLocks())
      callbacks.onDisplaced = vi.fn()
    })

    afterEach(() => {
      restoreLocks()
    })

    it('takes the account over from the tab that has it before starting the worker', async () => {
      const holder = locks.request(activeTabLockName('acc-1'), () => new Promise<void>(() => {}))

      await manager.initialize('acc-1')

      await expect(holder).rejects.toMatchObject({ name: 'AbortError' })
      expect(mockSyncApi.initRepo).toHaveBeenCalledTimes(1)
      expect(manager.isDisplaced()).toBe(false)
    })

    it('closes the worker without a reset when displaced, and tells the app', async () => {
      await manager.initialize('acc-1')

      manager.markDisplaced()

      await vi.waitFor(() => expect(callbacks.onDisplaced).toHaveBeenCalledTimes(1))
      expect(manager.isDisplaced()).toBe(true)
      expect(manager.getSyncApi()).toBeNull()
      expect(workers[0].terminate).toHaveBeenCalled()
      expect(callbacks.onShutdownCleanup).toHaveBeenCalledWith({ internalRestart: true })
    })

    it('starts again, taking over, on the next initialize', async () => {
      await manager.initialize('acc-1')
      manager.markDisplaced()
      await vi.waitFor(() => expect(callbacks.onDisplaced).toHaveBeenCalled())

      await manager.initialize('acc-1')

      expect(manager.isDisplaced()).toBe(false)
      expect(workers).toHaveLength(2)
      expect(manager.getSyncApi()).not.toBeNull()
    })

    describe('starting again by itself', () => {
      const LOCK = activeTabLockName('acc-1')
      let displacedOther: Mock

      /** Another tab's engine takes the account, as when the user opens one */
      async function openOtherTab() {
        displacedOther = vi.fn()
        const lock = new ActiveTabLock('acc-1', { onDisplaced: displacedOther })
        await lock.acquire()
        return lock
      }

      beforeEach(() => {
        vi.useFakeTimers()
      })

      afterEach(() => {
        vi.useRealTimers()
      })

      it.each([
        ['a failed start', async () => {
          mockSyncApi.initRepo.mockRejectedValueOnce(new Error('transient'))
          await expect(manager.initialize('acc-1')).rejects.toThrow('transient')
        }],
        ['a crash', async () => {
          await manager.initialize('acc-1')
          workers[0].dispatchEvent(new ErrorEvent('error', { message: 'crash' }))
        }],
      ])('leaves the account to a tab opened after %s', async (_, fail) => {
        await fail()
        const other = await openOtherTab()

        await vi.advanceTimersByTimeAsync(INIT_RETRY_DELAYS[0] + 6000)

        expect(displacedOther).not.toHaveBeenCalled()
        expect(locks.isHeld(LOCK)).toBe(true)
        expect(workers).toHaveLength(1)
        expect(manager.isDisplaced()).toBe(true)
        expect(callbacks.onDisplaced).toHaveBeenCalledTimes(1)
        other.release()
      })

      it('waits for the last worker to let go of the account', async () => {
        await manager.initialize('acc-1')
        const lock = await openOtherTab()
        workers[0].dispatchEvent(new ErrorEvent('error', { message: 'crash' }))

        await vi.advanceTimersByTimeAsync(3000)
        expect(workers).toHaveLength(1)
        lock.release()
        await vi.advanceTimersByTimeAsync(1000)

        expect(workers).toHaveLength(2)
        expect(manager.isDisplaced()).toBe(false)
        expect(displacedOther).not.toHaveBeenCalled()
      })
    })

    it('retries the takeover once when another tab takes the lock first', async () => {
      mockSyncApi.initRepo.mockRejectedValueOnce(new ActiveTabTakenError())

      await manager.initialize('acc-1')

      expect(mockSyncApi.initRepo).toHaveBeenCalledTimes(2)
      expect(manager.isDisplaced()).toBe(false)
    })

    it('leaves the account to the other tab when it wins twice', async () => {
      mockSyncApi.initRepo
        .mockRejectedValueOnce(new ActiveTabTakenError())
        .mockRejectedValueOnce(new ActiveTabTakenError())

      await manager.initialize('acc-1')

      expect(manager.isDisplaced()).toBe(true)
      await vi.waitFor(() => expect(callbacks.onDisplaced).toHaveBeenCalledTimes(1))
      expect(callbacks.onFatalError).not.toHaveBeenCalled()
    })
  })
})
