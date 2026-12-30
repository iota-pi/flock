import { createSyncBridge } from './SyncBridge'
import { SyncDOMListeners } from './SyncDOMListeners'
import * as Comlink from 'comlink'
import { getVaultStorageNames } from '../shared/storageNames'
import type { ItemId } from '@vault/shared'
import { createFakeSink, createFakeTelemetry } from './__test__/fakeHost'
import type { ManualRecoveryEntry } from '../shared/manualRecoveryStore'
import { attemptSessionRecovery } from '../keys/sessionRecovery'
import { resumePendingReencryption } from '../keys/reencrypt'
import * as vaultModule from '../keys/vault'
import * as sessionModule from '../keys/session'
import * as storedMetadataModule from '../keys/storedMetadata'
import * as sessionRecoveryModule from '../keys/sessionRecovery'
import * as reencryptModule from '../keys/reencrypt'
import { spyOnExports } from '../../test/moduleMocks'

const mockSyncApi = {
  setOnlineState: vi.fn().mockResolvedValue(undefined),
  initRepo: vi.fn().mockResolvedValue(undefined),
  bootstrapItems: vi.fn().mockResolvedValue(undefined),
  clearAutomergeDocStore: vi.fn().mockResolvedValue(undefined),
  listRecoveryItems: vi.fn().mockResolvedValue([]),
  forceSync: vi.fn().mockResolvedValue(undefined),
  fullResync: vi.fn().mockResolvedValue(undefined),
  shutdown: vi.fn().mockResolvedValue(undefined),
  mutateItem: vi.fn().mockResolvedValue(undefined),
  createItem: vi.fn().mockResolvedValue(undefined),
  storeItems: vi.fn().mockResolvedValue(undefined),
  mutateMetadata: vi.fn().mockResolvedValue(undefined),
  exportAllBinaries: vi.fn().mockResolvedValue({ documents: {}, skipped: [] }),
  restoreFromBinaries: vi.fn().mockResolvedValue(['doc-1']),
  retryRecoveryItem: vi.fn().mockResolvedValue(undefined),
  replaceFromServer: vi.fn().mockResolvedValue(undefined),
  forceOverwriteRecoveryItem: vi.fn().mockResolvedValue(undefined),
  forceDeleteRecoveryItem: vi.fn().mockResolvedValue(undefined),
  dismissRecoveryItem: vi.fn().mockResolvedValue(undefined),
  updateVaultKey: vi.fn().mockResolvedValue(undefined),
  updateAuthToken: vi.fn().mockResolvedValue(undefined),
  failAuthTokenRefresh: vi.fn().mockResolvedValue(undefined),
  reencryptAllItems: vi.fn().mockResolvedValue({ succeeded: [], failed: [] }),
  flushSync: vi.fn().mockResolvedValue(undefined),
  pushSnapshots: vi.fn().mockResolvedValue(undefined),
  onPageHidden: vi.fn().mockResolvedValue(undefined),
  retrySave: vi.fn().mockResolvedValue({ success: true }),
  setVisibility: vi.fn().mockResolvedValue(undefined),
  ping: vi.fn().mockResolvedValue(undefined),
}

let lastEventPort: MessagePort | null = null

class MockWorker {
  url: string
  options: any
  terminate = vi.fn()
  postMessage = vi.fn((data: any) => {
    if (data && data.type === 'EVENT_PORT' && data.port) {
      lastEventPort = data.port
    }
  })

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

const sink = createFakeSink()

/** Lets every pending promise callback run, for checking that something has not happened */
const flushPromises = () => new Promise(resolve => setTimeout(resolve, 0))
const lockVault = vi.fn().mockResolvedValue(undefined)
// Workers are created through globalThis.Worker at call time, so tests can swap in their own mock
const SyncBridge = createSyncBridge({
  createWorker: () => new Worker('vault.worker.js', { type: 'module' }),
  sink,
  telemetry: createFakeTelemetry(),
  getAccountId: () => null,
  lockVault,
})

beforeEach(() => {
  spyOnExports(vaultModule, {
    exportKeyringData: vi.fn().mockResolvedValue('test-key'),
    reloadKeyringFromStorage: vi.fn().mockResolvedValue({ success: true, keyringData: 'reloaded-key' }),
    hasVaultKey: vi.fn().mockReturnValue(true),
    syncKeyringFromServer: vi.fn().mockResolvedValue(undefined),
  })
  spyOnExports(sessionModule, {
    getVaultSession: vi.fn().mockReturnValue(null),
    handleSessionExpired: vi.fn().mockResolvedValue('restored'),
    getKeyHash: vi.fn().mockReturnValue(null),
    onLateSession: vi.fn().mockReturnValue(() => undefined),
  })
  spyOnExports(storedMetadataModule, {
  })
  spyOnExports(sessionRecoveryModule, {
    attemptSessionRecovery: vi.fn().mockResolvedValue(true),
  })
  spyOnExports(reencryptModule, {
    resumePendingReencryption: vi.fn().mockResolvedValue(undefined),
  })
  spyOnExports(Comlink, {
    wrap: vi.fn(() => mockSyncApi),
    proxy: vi.fn(cb => cb),
  })
})

describe('SyncBridge', () => {
  let originalWorker: any

  beforeEach(() => {
    originalWorker = globalThis.Worker
    globalThis.Worker = MockWorker as any
    localStorage.setItem(getVaultStorageNames().vaultMetadataKey, JSON.stringify({ account: 'test-account', key: 'test-key' }))
    vi.clearAllMocks()
    mockSyncApi.setOnlineState.mockResolvedValue(undefined)
    mockSyncApi.initRepo.mockResolvedValue(undefined)
    mockSyncApi.bootstrapItems.mockResolvedValue(undefined)
    mockSyncApi.clearAutomergeDocStore.mockResolvedValue(undefined)
    mockSyncApi.listRecoveryItems.mockResolvedValue([])
    mockSyncApi.forceSync.mockResolvedValue(undefined)
    mockSyncApi.fullResync.mockResolvedValue(undefined)
    mockSyncApi.shutdown.mockResolvedValue(undefined)
    mockSyncApi.mutateItem.mockResolvedValue(undefined)
    mockSyncApi.createItem.mockResolvedValue(undefined)
    mockSyncApi.storeItems.mockResolvedValue(undefined)
    mockSyncApi.mutateMetadata.mockResolvedValue(undefined)
    mockSyncApi.exportAllBinaries.mockResolvedValue({ documents: {}, skipped: [] })
    mockSyncApi.restoreFromBinaries.mockResolvedValue(['doc-1'])
    mockSyncApi.retryRecoveryItem.mockResolvedValue(undefined)
    mockSyncApi.forceOverwriteRecoveryItem.mockResolvedValue(undefined)
    mockSyncApi.forceDeleteRecoveryItem.mockResolvedValue(undefined)
    mockSyncApi.dismissRecoveryItem.mockResolvedValue(undefined)
    mockSyncApi.updateVaultKey.mockResolvedValue(undefined)
    mockSyncApi.reencryptAllItems.mockResolvedValue(undefined)
    mockSyncApi.flushSync.mockResolvedValue(undefined)
    Object.assign(sink.state, { syncStatus: 'idle', fatalError: null, syncWarning: null })
  })

  afterEach(async () => {
    globalThis.Worker = originalWorker
    localStorage.clear()
    await SyncBridge.shutdown()
    vi.restoreAllMocks()
  })

  it('responds to online and offline events', async () => {
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)

    await SyncBridge.initialize('test-account')
    expect(mockSyncApi.setOnlineState).toHaveBeenLastCalledWith(true)

    // Offline network event -> should trigger setOnlineState(false)
    onLineSpy.mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    expect(mockSyncApi.setOnlineState).toHaveBeenLastCalledWith(false)

    // Online network event -> should trigger setOnlineState(true)
    onLineSpy.mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
    expect(mockSyncApi.setOnlineState).toHaveBeenLastCalledWith(true)

    onLineSpy.mockRestore()
  })

  describe('a network change while the worker is starting', () => {
    /** Starts sync, changing the online state while the worker opens the account's docs or loads its items */
    async function startThrough(
      change: { from: boolean, to: boolean },
      during: 'initRepo' | 'bootstrapItems',
    ): Promise<void> {
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(change.from)
      const step = Promise.withResolvers<void>()
      mockSyncApi[during].mockClear().mockReturnValueOnce(step.promise)
      const started = SyncBridge.initialize('test-account')
      await vi.waitFor(() => expect(mockSyncApi[during]).toHaveBeenCalled())
      onLine.mockReturnValue(change.to)
      window.dispatchEvent(new Event(change.to ? 'online' : 'offline'))
      step.resolve()
      await started
      await flushPromises()
    }

    it.each(['initRepo', 'bootstrapItems'] as const)('tells the worker it came online during %s', async during => {
      await startThrough({ from: false, to: true }, during)
      expect(mockSyncApi.setOnlineState).toHaveBeenLastCalledWith(true)
    })

    it('recovers the session and syncs, as for any reconnect', async () => {
      await startThrough({ from: false, to: true }, 'bootstrapItems')
      expect(attemptSessionRecovery).toHaveBeenCalledExactlyOnceWith('test-account')
      expect(mockSyncApi.flushSync).toHaveBeenCalledTimes(1)
    })

    it('tells the worker it went offline', async () => {
      await startThrough({ from: true, to: false }, 'bootstrapItems')
      expect(mockSyncApi.setOnlineState).toHaveBeenLastCalledWith(false)
      expect(attemptSessionRecovery).not.toHaveBeenCalled()
    })

    it('tells a restarted worker, though the page was already listening', async () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      await SyncBridge.initialize('other-account')
      await startThrough({ from: false, to: true }, 'bootstrapItems')
      expect(mockSyncApi.setOnlineState).toHaveBeenLastCalledWith(true)
    })

    it('reports nothing more when the state is the one the worker started with', async () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      await SyncBridge.initialize('test-account')
      await flushPromises()
      expect(mockSyncApi.setOnlineState).toHaveBeenCalledExactlyOnceWith(true)
      expect(attemptSessionRecovery).not.toHaveBeenCalled()
    })
  })

  describe('other changes on the page while the worker is starting', () => {
    /** Starts sync, and holds it once the worker is opening the account's docs or loading its items */
    async function holdStart(during: 'initRepo' | 'bootstrapItems') {
      const step = Promise.withResolvers<void>()
      mockSyncApi[during].mockClear().mockReturnValueOnce(step.promise)
      const started = SyncBridge.initialize('test-account')
      await vi.waitFor(() => expect(mockSyncApi[during]).toHaveBeenCalled())
      vi.mocked(mockSyncApi.updateVaultKey).mockClear()
      mockSyncApi.updateAuthToken.mockClear()
      return {
        finish: async () => {
          step.resolve()
          await started
        },
        fail: async () => {
          step.reject(new Error('could not start'))
          await started.catch(() => {})
        },
      }
    }

    const rotateInAnotherTab = () => {
      window.dispatchEvent(new StorageEvent('storage', { key: getVaultStorageNames().keyringCacheKey }))
    }

    it.each(['initRepo', 'bootstrapItems'] as const)('passes on a key rotated in another tab during %s', async during => {
      const start = await holdStart(during)
      rotateInAnotherTab()
      await vi.waitFor(() => expect(mockSyncApi.updateVaultKey).toHaveBeenCalledExactlyOnceWith('reloaded-key'))
      await start.finish()
    })

    it('reads the keyring again for a key rotated before there is a worker', async () => {
      const started = SyncBridge.initialize('test-account')
      rotateInAnotherTab()
      expect(vaultModule.reloadKeyringFromStorage).toHaveBeenCalledTimes(1)
      await started
    })

    it('fetches a key the worker lacks and passes it on', async () => {
      const start = await holdStart('bootstrapItems')
      vi.mocked(vaultModule.hasVaultKey).mockReturnValueOnce(false)
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '3' })
      await vi.waitFor(() => expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('reloaded-key'))
      expect(vaultModule.syncKeyringFromServer).toHaveBeenCalledWith('test-account')
      await start.finish()
    })

    it('answers a request for a new session token', async () => {
      const start = await holdStart('bootstrapItems')
      vi.mocked(sessionModule.getVaultSession).mockReturnValue('new-session')
      lastEventPort!.postMessage({ type: 'tokenRefreshNeeded' })
      await vi.waitFor(() => expect(mockSyncApi.updateAuthToken).toHaveBeenCalledExactlyOnceWith('new-session'))
      await start.finish()
    })

    it('tells the worker the page was hidden, before it loads the items', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      mockSyncApi.setVisibility.mockClear()
      const start = await holdStart('bootstrapItems')
      expect(mockSyncApi.setVisibility).toHaveBeenCalledWith(false, false)
      await start.finish()
    })

    it('logs nothing for a page event that a failed start rejects', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const start = await holdStart('initRepo')
      mockSyncApi.setVisibility.mockRejectedValueOnce(new Error('could not start'))
      window.dispatchEvent(new Event('focus'))
      await flushPromises()
      expect(errorSpy).not.toHaveBeenCalled()
      await start.fail()
    })
  })

  describe('reconnect coordination', () => {
    it('coordinates session recovery, warning clearing, sync flush, and reencryption on reconnect', async () => {
      vi.mocked(attemptSessionRecovery).mockResolvedValue(true)
      vi.mocked(resumePendingReencryption).mockResolvedValue(undefined)
      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)

      await SyncBridge.initialize('test-reconnect-account')
      Object.assign(sink.state, { syncWarning: 'Warning to be cleared' })
      vi.clearAllMocks()

      window.dispatchEvent(new Event('online'))

      await vi.waitFor(() => {
        expect(attemptSessionRecovery).toHaveBeenCalledWith('test-reconnect-account')
        expect(mockSyncApi.flushSync).toHaveBeenCalledTimes(1)
      })

      expect(sink.state.syncWarning).toBeNull()
      expect(resumePendingReencryption).toHaveBeenCalledWith(SyncBridge, 'test-reconnect-account')

      onLineSpy.mockRestore()
    })

    it('does not clear sync warning or flush sync when session recovery fails', async () => {
      vi.mocked(attemptSessionRecovery).mockResolvedValue(false)
      vi.mocked(resumePendingReencryption).mockResolvedValue(undefined)
      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)

      await SyncBridge.initialize('test-failed-recovery-account')
      Object.assign(sink.state, { syncWarning: 'Persistent sync warning' })
      vi.clearAllMocks()

      window.dispatchEvent(new Event('online'))

      await vi.waitFor(() => {
        expect(attemptSessionRecovery).toHaveBeenCalledWith('test-failed-recovery-account')
        expect(resumePendingReencryption).toHaveBeenCalledWith(SyncBridge, 'test-failed-recovery-account')
      })

      expect(mockSyncApi.flushSync).not.toHaveBeenCalled()
      expect(sink.state.syncWarning).toBe('Persistent sync warning')

      onLineSpy.mockRestore()
    })

    it('does not trigger session recovery or flush on offline event', async () => {
      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)

      await SyncBridge.initialize('test-offline-account')
      vi.clearAllMocks()

      window.dispatchEvent(new Event('offline'))

      await vi.waitFor(() => {
        expect(mockSyncApi.setOnlineState).toHaveBeenCalledWith(false)
      })

      expect(attemptSessionRecovery).not.toHaveBeenCalled()
      expect(mockSyncApi.flushSync).not.toHaveBeenCalled()
      expect(resumePendingReencryption).not.toHaveBeenCalled()

      onLineSpy.mockRestore()
    })

    it('aborts reconnect pipeline if network goes offline while attempting session recovery', async () => {
      let resolveRecovery!: (val: boolean) => void
      const recoveryPromise = new Promise<boolean>(resolve => {
        resolveRecovery = resolve
      })
      vi.mocked(attemptSessionRecovery).mockImplementation(() => recoveryPromise)
      vi.mocked(resumePendingReencryption).mockResolvedValue(undefined)

      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      await SyncBridge.initialize('test-abort-account')
      vi.clearAllMocks()

      window.dispatchEvent(new Event('online'))

      await vi.waitFor(() => {
        expect(attemptSessionRecovery).toHaveBeenCalledWith('test-abort-account')
      })

      // Network goes offline before session recovery finishes
      onLineSpy.mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))

      // Resolve recovery now that we're offline
      resolveRecovery(true)

      await flushPromises()

      expect(mockSyncApi.flushSync).not.toHaveBeenCalled()
      expect(resumePendingReencryption).not.toHaveBeenCalled()

      onLineSpy.mockRestore()
    })
  })

  it('stops the DOM listeners on shutdown', async () => {
    const stopSpy = vi.spyOn(SyncDOMListeners.prototype, 'stop')

    await SyncBridge.initialize('test-account')
    stopSpy.mockClear()
    await SyncBridge.shutdown()

    expect(stopSpy).toHaveBeenCalledTimes(1)
    stopSpy.mockRestore()
  })

  it('tells the worker when the document becomes hidden, without forcing snapshots up', async () => {
    await SyncBridge.initialize('test-account')

    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))

    expect(mockSyncApi.onPageHidden).toHaveBeenCalledTimes(1)
    expect(mockSyncApi.pushSnapshots).not.toHaveBeenCalled()

    visibilitySpy.mockRestore()
  })

  it('tells the worker the page visibility, and when the user comes back to it', async () => {
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    await SyncBridge.initialize('test-account')
    await vi.waitFor(() => expect(mockSyncApi.setVisibility).toHaveBeenCalledWith(true, false))

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(mockSyncApi.setVisibility).toHaveBeenLastCalledWith(true, true))
    expect(mockSyncApi.pushSnapshots).not.toHaveBeenCalled()

    visibilitySpy.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(mockSyncApi.setVisibility).toHaveBeenLastCalledWith(false, false))

    visibilitySpy.mockRestore()
  })

  describe('session token refresh', () => {
    const refreshTo = async (recovery: 'restored' | 'unreachable' | 'lost', before: string, after: string) => {
      const session = vi.mocked(sessionModule.getVaultSession)
      session.mockReturnValue(before)
      vi.mocked(sessionModule.handleSessionExpired).mockImplementation(async () => {
        session.mockReturnValue(after)
        return recovery
      })
      await SyncBridge.initialize('test-refresh-account')
      Object.assign(sink.state, { syncWarning: 'Sync paused' })
      vi.clearAllMocks()
      lastEventPort!.postMessage({ type: 'tokenRefreshNeeded' })
    }

    it('fails the refresh when the server is out of reach, and leaves the rest to the retries', async () => {
      await refreshTo('unreachable', '', '')

      await vi.waitFor(() => expect(mockSyncApi.failAuthTokenRefresh).toHaveBeenCalledTimes(1))

      expect(mockSyncApi.updateAuthToken).not.toHaveBeenCalled()
      expect(mockSyncApi.flushSync).not.toHaveBeenCalled()
    })

    it('resumes sync when a refresh restores a session that was lost', async () => {
      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)

      await refreshTo('restored', '', 'new-session')

      await vi.waitFor(() => expect(mockSyncApi.flushSync).toHaveBeenCalledTimes(1))

      expect(mockSyncApi.updateAuthToken).toHaveBeenCalledWith('new-session')
      expect(sink.state.syncWarning).toBeNull()

      onLineSpy.mockRestore()
    })

    it('only passes on the token when a live session is renewed', async () => {
      await refreshTo('restored', 'old-session', 'new-session')

      await vi.waitFor(() => expect(mockSyncApi.updateAuthToken).toHaveBeenCalledWith('new-session'))

      expect(mockSyncApi.flushSync).not.toHaveBeenCalled()
      expect(sink.state.syncWarning).toBe('Sync paused')
    })

    it('settles the refresh with no token when the server rejects the session', async () => {
      await refreshTo('lost', 'old-session', '')

      await vi.waitFor(() => expect(mockSyncApi.updateAuthToken).toHaveBeenCalledWith(null))

      expect(mockSyncApi.failAuthTokenRefresh).not.toHaveBeenCalled()
      expect(mockSyncApi.flushSync).not.toHaveBeenCalled()
    })
  })

  describe('keyring updates', () => {
    it('reloads keyring and updates worker on storage event for KEYRING_CACHE_KEY', async () => {
      const { reloadKeyringFromStorage } = await import('../keys/vault')
      vi.mocked(reloadKeyringFromStorage).mockResolvedValueOnce({
        success: true,
        keyringData: 'new-keyring-version-2',
      })

      await SyncBridge.initialize('test-account')

      const storageEvent = new StorageEvent('storage', {
        key: 'test-vault-keyring-cache',
      })
      window.dispatchEvent(storageEvent)

      await vi.waitFor(() => {
        expect(reloadKeyringFromStorage).toHaveBeenCalledWith()
        expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('new-keyring-version-2')
      })
    })

    it('locks vault when storage reload indicates passwordChanged', async () => {
      const { reloadKeyringFromStorage } = await import('../keys/vault')
      vi.mocked(reloadKeyringFromStorage).mockResolvedValueOnce({
        success: false,
        passwordChanged: true,
      })

      await SyncBridge.initialize('test-account')

      const storageEvent = new StorageEvent('storage', {
        key: 'test-vault-keyring-cache',
      })
      window.dispatchEvent(storageEvent)

      await vi.waitFor(() => {
        expect(lockVault).toHaveBeenCalled()
      })
    })

    describe('when lockVault shuts the bridge down, as Flock\'s does', () => {
      let shutdownFinished: boolean

      beforeEach(async () => {
        const { reloadKeyringFromStorage } = await import('../keys/vault')
        vi.mocked(reloadKeyringFromStorage).mockResolvedValueOnce({
          success: false,
          passwordChanged: true,
        })
        shutdownFinished = false
        lockVault.mockImplementationOnce(async () => {
          await SyncBridge.shutdown()
          shutdownFinished = true
        })
        await SyncBridge.initialize('test-account')
      })

      it('finishes locking after a storage event', async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: getVaultStorageNames().keyringCacheKey }))

        await vi.waitFor(() => expect(shutdownFinished).toBe(true))
        expect(lockVault).toHaveBeenCalledTimes(1)
      })

      it('finishes locking after a PASSWORD_CHANGED message', async () => {
        const channel = new BroadcastChannel(getVaultStorageNames().vaultEventsChannel)
        channel.postMessage({ type: 'PASSWORD_CHANGED', account: 'test-account' })
        channel.close()

        await vi.waitFor(() => expect(shutdownFinished).toBe(true))
        expect(lockVault).toHaveBeenCalledTimes(1)
      })
    })

    it('reloads keyring and updates worker when keyVersionMissing event is received', async () => {
      const { reloadKeyringFromStorage } = await import('../keys/vault')
      vi.mocked(reloadKeyringFromStorage).mockResolvedValueOnce({
        success: true,
        keyringData: 'new-keyring-version-3',
      })

      await SyncBridge.initialize('test-account')

      expect(lastEventPort).not.toBeNull()
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '3' })

      await vi.waitFor(() => {
        expect(reloadKeyringFromStorage).toHaveBeenCalledWith()
        expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('new-keyring-version-3')
      })
    })

    it('fetches keyring from server when keyVersionMissing references a key not in local storage', async () => {
      const { reloadKeyringFromStorage, syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      vi.mocked(hasVaultKey).mockReturnValueOnce(false)
      vi.mocked(syncKeyringFromServer).mockResolvedValueOnce(true)
      vi.mocked(reloadKeyringFromStorage)
        .mockResolvedValueOnce({ success: true, keyringData: 'old-key' })
        .mockResolvedValueOnce({ success: true, keyringData: 'server-fetched-keyring-version-5' })

      await SyncBridge.initialize('test-account')

      expect(lastEventPort).not.toBeNull()
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '5' })

      await vi.waitFor(() => {
        expect(syncKeyringFromServer).toHaveBeenCalledWith('test-account')
        expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('server-fetched-keyring-version-5')
      })
    })

    it('coalesces concurrent keyVersionMissing events to prevent duplicate server calls', async () => {
      const { reloadKeyringFromStorage, syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      let serverSynced = false
      vi.mocked(hasVaultKey).mockImplementation(() => serverSynced)

      let resolveServerSync!: () => void
      const serverSyncPromise = new Promise<void>(resolve => {
        resolveServerSync = resolve
      })
      vi.mocked(syncKeyringFromServer).mockImplementation(async () => {
        await serverSyncPromise
        serverSynced = true
        return true
      })
      vi.mocked(reloadKeyringFromStorage).mockImplementation(async () => ({
        success: true,
        keyringData: serverSynced ? 'coalesced-keyring' : 'old-keyring',
      }))

      await SyncBridge.initialize('test-account')

      expect(lastEventPort).not.toBeNull()
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '7' })
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '7' })
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '7' })

      await vi.waitFor(() => {
        expect(syncKeyringFromServer).toHaveBeenCalledTimes(1)
      })

      resolveServerSync()

      await vi.waitFor(() => {
        expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('coalesced-keyring')
      })

      expect(syncKeyringFromServer).toHaveBeenCalledTimes(1)

      vi.mocked(hasVaultKey).mockReturnValue(true)
      vi.mocked(syncKeyringFromServer).mockResolvedValue(true)
      vi.mocked(reloadKeyringFromStorage).mockResolvedValue({ success: true, keyringData: 'reloaded-key' })
    })

    it('coalesces concurrent keyVersionMissing events for different key versions into a single server call', async () => {
      const { reloadKeyringFromStorage, syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      let serverSynced = false
      vi.mocked(hasVaultKey).mockImplementation(() => serverSynced)

      let resolveServerSync!: () => void
      const serverSyncPromise = new Promise<void>(resolve => {
        resolveServerSync = resolve
      })
      vi.mocked(syncKeyringFromServer).mockImplementation(async () => {
        await serverSyncPromise
        serverSynced = true
        return true
      })
      vi.mocked(reloadKeyringFromStorage).mockImplementation(async () => ({
        success: true,
        keyringData: serverSynced ? 'multi-key-keyring' : 'old-keyring',
      }))

      await SyncBridge.initialize('test-account')

      expect(lastEventPort).not.toBeNull()
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '7' })
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '8' })

      await vi.waitFor(() => {
        expect(syncKeyringFromServer).toHaveBeenCalledTimes(1)
      })

      resolveServerSync()

      await vi.waitFor(() => {
        expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('multi-key-keyring')
      })

      expect(syncKeyringFromServer).toHaveBeenCalledTimes(1)

      vi.mocked(hasVaultKey).mockReturnValue(true)
      vi.mocked(syncKeyringFromServer).mockResolvedValue(true)
      vi.mocked(reloadKeyringFromStorage).mockResolvedValue({ success: true, keyringData: 'reloaded-key' })
    })

    it('handles network error gracefully without looping when syncing keyring from server', async () => {
      const { reloadKeyringFromStorage, syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      vi.mocked(hasVaultKey).mockReturnValue(false)

      let rejectServerSync!: (err: Error) => void
      const serverSyncPromise = new Promise<void>((_, reject) => {
        rejectServerSync = reject
      })
      vi.mocked(syncKeyringFromServer).mockImplementation(async () => {
        await serverSyncPromise
        return true
      })
      vi.mocked(reloadKeyringFromStorage).mockResolvedValue({
        success: true,
        keyringData: 'fallback-local-keyring',
      })

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      await SyncBridge.initialize('test-account')

      expect(lastEventPort).not.toBeNull()
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '9' })
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '9' })

      await vi.waitFor(() => {
        expect(syncKeyringFromServer).toHaveBeenCalledTimes(1)
      })

      rejectServerSync(new Error('Network offline'))

      await vi.waitFor(() => {
        expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('fallback-local-keyring')
      })

      expect(syncKeyringFromServer).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        '[SyncBridge] Failed to sync keyring from server:',
        expect.any(Error),
      )

      vi.mocked(hasVaultKey).mockReturnValue(true)
      vi.mocked(syncKeyringFromServer).mockResolvedValue(true)
      vi.mocked(reloadKeyringFromStorage).mockResolvedValue({ success: true, keyringData: 'reloaded-key' })
    })

    it('keeps a key version the server sync failed to fetch, retrying it at the next keyring update', async () => {
      const { reloadKeyringFromStorage, syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      vi.mocked(hasVaultKey).mockReturnValue(false)
      vi.mocked(syncKeyringFromServer).mockRejectedValueOnce(new Error('Network offline'))
      vi.mocked(reloadKeyringFromStorage).mockResolvedValue({ success: true, keyringData: 'local-keyring' })
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      await SyncBridge.initialize('test-account')

      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '10' })
      await vi.waitFor(() => {
        expect(syncKeyringFromServer).toHaveBeenCalledTimes(1)
        expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('local-keyring')
      })

      // A later keyring update without a version still looks for it
      vi.mocked(syncKeyringFromServer).mockResolvedValueOnce(true)
      window.dispatchEvent(new StorageEvent('storage', { key: 'test-vault-keyring-cache' }))
      await vi.waitFor(() => {
        expect(syncKeyringFromServer).toHaveBeenCalledTimes(2)
      })

      vi.mocked(hasVaultKey).mockReturnValue(true)
      vi.mocked(syncKeyringFromServer).mockResolvedValue(true)
      vi.mocked(reloadKeyringFromStorage).mockResolvedValue({ success: true, keyringData: 'reloaded-key' })
    })
  })

  it('delegates retrySave to syncApi', async () => {
    await SyncBridge.initialize('test-account')
    mockSyncApi.retrySave.mockResolvedValueOnce({ success: true })

    const res = await SyncBridge.retrySave()
    expect(mockSyncApi.retrySave).toHaveBeenCalled()
    expect(res).toEqual({ success: true })
  })

  it('flushes item updates asynchronously via setTimeout', async () => {
    let capturedEventPort: MessagePort | null = null
    globalThis.Worker = class extends MockWorker {
      postMessage = vi.fn((msg: any) => {
        if (msg?.type === 'EVENT_PORT') {
          capturedEventPort = msg.port
        }
      })
    } as any

    const updateItemsSpy = sink.updateItems

    await SyncBridge.initialize('test-account')
    expect(capturedEventPort).not.toBeNull()

    capturedEventPort!.postMessage({
      type: 'itemUpdated',
      id: 'item-1',
      item: { id: 'item-1', name: 'Test Item' } as any,
    })

    // Should not have updated synchronously
    expect(updateItemsSpy).not.toHaveBeenCalled()

    await vi.waitFor(() => {
      expect(updateItemsSpy).toHaveBeenCalledWith([
        { id: 'item-1', item: expect.objectContaining({ id: 'item-1', name: 'Test Item' }) },
      ])
    })
  })

  it('queues mutations during worker crash and applies them after restart', async () => {
    vi.useFakeTimers()
    let capturedWorker: any = null
    globalThis.Worker = class extends MockWorker {
      constructor(url: string, options: any) {
        super(url, options)
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        capturedWorker = this
      }
    } as any

    await SyncBridge.initialize('test-account')
    expect(capturedWorker).not.toBeNull()

    // Crash the worker
    capturedWorker.dispatchEvent(new ErrorEvent('error', { message: 'crash' }))

    // Issue mutation during restart gap
    let mutationResolved = false
    const mutatePromise = SyncBridge.mutateItem('item-1' as ItemId, { name: 'queued' }).then(() => {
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

  describe('calls in flight when the worker closes', () => {
    /** A call the worker never answers, as when it hangs or is terminated first */
    const unanswered = () => new Promise<never>(() => {})
    let workers: MockWorker[]

    beforeEach(() => {
      workers = []
      globalThis.Worker = class extends MockWorker {
        constructor(url: string, options: any) {
          super(url, options)
          workers.push(this)
        }
      } as any
      sink.onMutationFailed.mockClear()
    })

    const crash = () => workers.at(-1)!.dispatchEvent(new ErrorEvent('error', { message: 'crash' }))

    const updateKeyring = () => {
      window.dispatchEvent(new StorageEvent('storage', { key: getVaultStorageNames().keyringCacheKey }))
    }

    /** Watches how a call ends, so that one that never does fails an assertion rather than timing out */
    function watch(call: Promise<unknown>) {
      const outcome = { resolved: vi.fn(), rejected: vi.fn() }
      call.then(outcome.resolved, outcome.rejected)
      return outcome
    }

    it.each([
      ['mutateItem', 'edit', () => SyncBridge.mutateItem('item-1' as ItemId, {})],
      ['createItem', 'create', () => SyncBridge.createItem({ id: 'item-1' } as any)],
      ['storeItems', 'store', () => SyncBridge.storeItems([])],
      ['mutateMetadata', 'metadata', () => SyncBridge.mutateMetadata({})],
    ] as const)('rejects %s when the worker crashes, and tells the sink once', async (name, mutationType, mutate) => {
      await SyncBridge.initialize('test-account')
      mockSyncApi[name].mockImplementationOnce(unanswered)
      const outcome = watch(mutate())
      await vi.waitFor(() => expect(mockSyncApi[name]).toHaveBeenCalled())

      crash()
      await vi.waitFor(() => expect(outcome.rejected).toHaveBeenCalled())

      expect(sink.onMutationFailed).toHaveBeenCalledExactlyOnceWith({ mutationType })
    })

    it('finishes a shutdown when the worker crashed during a keyring update', async () => {
      await SyncBridge.initialize('test-account')
      mockSyncApi.updateVaultKey.mockImplementationOnce(unanswered)
      updateKeyring()
      await vi.waitFor(() => expect(mockSyncApi.updateVaultKey).toHaveBeenCalled())

      crash()
      await SyncBridge.ensureReady()
      expect(workers).toHaveLength(2)
      const shutdown = watch(SyncBridge.shutdown())

      await vi.waitFor(() => expect(shutdown.resolved).toHaveBeenCalled())
      expect(mockSyncApi.shutdown).toHaveBeenCalledTimes(1)
    })

    it('shuts down at once during a keyring update that a hung worker never answers', async () => {
      await SyncBridge.initialize('test-account')
      mockSyncApi.updateVaultKey.mockImplementationOnce(unanswered)
      updateKeyring()
      await vi.waitFor(() => expect(mockSyncApi.updateVaultKey).toHaveBeenCalled())
      sink.reset.mockClear()

      const shutdown = watch(SyncBridge.shutdown())

      // What the app shows is cleared before anything is waited for
      expect(sink.reset).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(shutdown.resolved).toHaveBeenCalled())
      expect(workers[0].terminate).toHaveBeenCalled()
    })

    it('clears what the app shows when shut down while a displaced worker is closing', async () => {
      await SyncBridge.initialize('test-account')
      const closed = Promise.withResolvers<undefined>()
      mockSyncApi.shutdown.mockImplementationOnce(() => closed.promise)
      sink.reset.mockClear()
      lastEventPort!.postMessage({ type: 'displaced' })
      await vi.waitFor(() => expect(mockSyncApi.shutdown).toHaveBeenCalled())
      expect(sink.reset).not.toHaveBeenCalled()

      const shutdown = watch(SyncBridge.shutdown())

      expect(sink.reset).toHaveBeenCalledTimes(1)
      closed.resolve(undefined)
      await vi.waitFor(() => expect(shutdown.resolved).toHaveBeenCalled())
    })

    it('drops a keyring update that the server answers after a shutdown', async () => {
      const { reloadKeyringFromStorage, syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      const serverKeyring = Promise.withResolvers<boolean>()
      await SyncBridge.initialize('test-account')
      vi.mocked(hasVaultKey).mockReturnValue(false)
      vi.mocked(syncKeyringFromServer).mockReturnValueOnce(serverKeyring.promise)
      lastEventPort!.postMessage({ type: 'keyVersionMissing', kver: '5' })
      await vi.waitFor(() => expect(syncKeyringFromServer).toHaveBeenCalled())

      const shutdown = watch(SyncBridge.shutdown())
      await vi.waitFor(() => expect(shutdown.resolved).toHaveBeenCalled())
      await SyncBridge.initialize('other-account')
      mockSyncApi.updateVaultKey.mockClear()

      // The next session's cached keyring may not have been written yet, so it can look like a password change
      vi.mocked(reloadKeyringFromStorage).mockResolvedValueOnce({ success: false, passwordChanged: true })
      serverKeyring.resolve(true)
      await flushPromises()

      expect(lockVault).not.toHaveBeenCalled()
      expect(mockSyncApi.updateVaultKey).not.toHaveBeenCalled()
    })

    it('passes later keys to the new worker when the last one crashed during a keyring update', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await SyncBridge.initialize('test-account')
      mockSyncApi.updateVaultKey.mockImplementationOnce(unanswered)
      updateKeyring()
      await vi.waitFor(() => expect(mockSyncApi.updateVaultKey).toHaveBeenCalledTimes(1))

      crash()
      await SyncBridge.ensureReady()
      updateKeyring()

      await vi.waitFor(() => expect(mockSyncApi.updateVaultKey).toHaveBeenCalledTimes(2))
      // The new worker started with the keyring, so the interrupted update isn't a failure
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Unhandled async error'), expect.anything())
    })

    it('says nothing about a change the worker answers while it shuts down', async () => {
      await SyncBridge.initialize('test-account')
      const stored = Promise.withResolvers<undefined>()
      mockSyncApi.mutateItem.mockImplementationOnce(() => stored.promise)
      mockSyncApi.shutdown.mockImplementationOnce(async () => {
        stored.resolve(undefined)
        await flushPromises()
      })
      const outcome = watch(SyncBridge.mutateItem('item-1' as ItemId, {}))
      await vi.waitFor(() => expect(mockSyncApi.mutateItem).toHaveBeenCalled())

      await SyncBridge.shutdown()

      expect(outcome.resolved).toHaveBeenCalled()
      expect(sink.onMutationFailed).not.toHaveBeenCalled()
    })

    it('tells the sink about a change the worker leaves unanswered when it shuts down', async () => {
      await SyncBridge.initialize('test-account')
      mockSyncApi.mutateItem.mockImplementationOnce(unanswered)
      const outcome = watch(SyncBridge.mutateItem('item-1' as ItemId, {}))
      await vi.waitFor(() => expect(mockSyncApi.mutateItem).toHaveBeenCalled())

      await SyncBridge.shutdown()

      await vi.waitFor(() => expect(outcome.rejected).toHaveBeenCalled())
      expect(sink.onMutationFailed).toHaveBeenCalledExactlyOnceWith({ mutationType: 'edit' })
    })

    it('logs no error for a page event the worker leaves unanswered when it shuts down', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await SyncBridge.initialize('test-account')
      mockSyncApi.setVisibility.mockClear().mockImplementationOnce(unanswered)
      window.dispatchEvent(new Event('focus'))
      expect(mockSyncApi.setVisibility).toHaveBeenCalled()

      await SyncBridge.shutdown()
      await flushPromises()

      expect(errorSpy).not.toHaveBeenCalled()
    })
  })

  it('preserves recovery entries subscriptions and app store state when the worker is replaced', async () => {
    await SyncBridge.initialize('test-account')

    const recoveryListener = vi.fn()
    SyncBridge.subscribeRecoveryItems(recoveryListener)
    expect(recoveryListener).toHaveBeenCalledTimes(1)

    // Another tab taking over closes the worker, and taking the account back starts a new one
    lastEventPort!.postMessage({ type: 'displaced' })
    await vi.waitFor(() => expect(sink.onDisplaced).toHaveBeenCalledTimes(1))
    await SyncBridge.initialize('test-account')
    expect(mockSyncApi.initRepo).toHaveBeenCalledTimes(2)

    // Listener shouldn't have been called with empty array upon shutdown
    expect(recoveryListener).toHaveBeenCalledTimes(1)
    // App store state shouldn't be reset
    expect(sink.reset).not.toHaveBeenCalled()
  })

  describe('local data that cannot be opened', () => {
    it('reloads a missing key from the server the first time, and hands over to the app the second', async () => {
      const { syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      vi.mocked(hasVaultKey).mockReturnValue(false)
      await SyncBridge.initialize('test-account')

      lastEventPort!.postMessage({ type: 'localDataUnavailable', kver: '3', unpushedChanges: 2 })
      await vi.waitFor(() => {
        expect(syncKeyringFromServer).toHaveBeenCalledWith('test-account')
      })
      expect(sink.onLocalDataUnavailable).not.toHaveBeenCalled()

      lastEventPort!.postMessage({ type: 'localDataUnavailable', kver: '3', unpushedChanges: 2 })
      await vi.waitFor(() => {
        expect(sink.onLocalDataUnavailable).toHaveBeenCalledWith({ unpushedChanges: 2 })
      })
      expect(mockSyncApi.shutdown).toHaveBeenCalled()
      vi.mocked(hasVaultKey).mockReturnValue(true)
    })

    it('does not fetch the keyring when the key is already loaded', async () => {
      const { syncKeyringFromServer, hasVaultKey } = await import('../keys/vault')
      vi.mocked(hasVaultKey).mockReturnValue(true)
      await SyncBridge.initialize('test-account')

      lastEventPort!.postMessage({ type: 'localDataUnavailable', unpushedChanges: 0 })
      // Events arrive in order, so once a later one is handled this one has been too
      lastEventPort!.postMessage({ type: 'retiringLegacyStores', accountId: 'test-account' })
      await vi.waitFor(() => expect(sink.beforeRetiringLegacyStores).toHaveBeenCalled())

      expect(syncKeyringFromServer).not.toHaveBeenCalled()
      expect(sink.onLocalDataUnavailable).not.toHaveBeenCalled()
    })

    it('discards the local data and starts again when asked', async () => {
      await SyncBridge.initialize('test-account')
      mockSyncApi.initRepo.mockClear()

      await SyncBridge.discardLocalDataAndRestart('test-account')

      expect(mockSyncApi.shutdown).toHaveBeenCalled()
      expect(mockSyncApi.initRepo).toHaveBeenCalledTimes(1)
    })

    it('passes a request to stop other tabs to the app', async () => {
      await SyncBridge.initialize('test-account')

      lastEventPort!.postMessage({ type: 'retiringLegacyStores', accountId: 'test-account' })

      await vi.waitFor(() => {
        expect(sink.beforeRetiringLegacyStores).toHaveBeenCalledWith('test-account')
      })
    })
  })

  describe('another tab taking over', () => {
    it('closes the worker without resetting what the app shows, and tells the app', async () => {
      await SyncBridge.initialize('test-account')
      sink.reset.mockClear()

      lastEventPort!.postMessage({ type: 'displaced' })

      await vi.waitFor(() => {
        expect(sink.onDisplaced).toHaveBeenCalledTimes(1)
      })
      expect(SyncBridge.isDisplaced()).toBe(true)
      expect(mockSyncApi.shutdown).toHaveBeenCalled()
      expect(sink.reset).not.toHaveBeenCalled()
    })

    it('reloads the keyring before taking the account back', async () => {
      const { reloadKeyringFromStorage, exportKeyringData } = await import('../keys/vault')
      await SyncBridge.initialize('test-account')
      lastEventPort!.postMessage({ type: 'displaced' })
      await vi.waitFor(() => expect(SyncBridge.isDisplaced()).toBe(true))
      mockSyncApi.initRepo.mockClear()
      const order: string[] = []
      vi.mocked(reloadKeyringFromStorage).mockImplementationOnce(async () => {
        order.push('reload')
        return { success: true, keyringData: 'reloaded-key' }
      })
      vi.mocked(exportKeyringData).mockImplementationOnce(async () => {
        order.push('export')
        return 'reloaded-key'
      })

      await SyncBridge.takeOverHere('test-account')

      expect(order).toEqual(['reload', 'export'])
      expect(mockSyncApi.initRepo).toHaveBeenCalledTimes(1)
      expect(SyncBridge.isDisplaced()).toBe(false)
    })

    it('locks the vault instead when the password changed while displaced', async () => {
      const { reloadKeyringFromStorage } = await import('../keys/vault')
      await SyncBridge.initialize('test-account')
      lastEventPort!.postMessage({ type: 'displaced' })
      await vi.waitFor(() => expect(SyncBridge.isDisplaced()).toBe(true))
      mockSyncApi.initRepo.mockClear()
      vi.mocked(reloadKeyringFromStorage).mockResolvedValueOnce({ success: false, passwordChanged: true })

      await SyncBridge.takeOverHere('test-account')

      expect(lockVault).toHaveBeenCalled()
      expect(mockSyncApi.initRepo).not.toHaveBeenCalled()
    })
  })

  describe('proxied worker methods', () => {
    it('throws an error if proxied methods are called before initialization', async () => {
      await expect(SyncBridge.mutateItem('item-1' as ItemId, { name: 'Test' })).rejects.toThrow(
        'SyncBridge not initialized'
      )
      await expect(SyncBridge.fullResync()).rejects.toThrow('SyncBridge not initialized')
    })

    it.each([
      ['mutateItem', 'edit', () => SyncBridge.mutateItem('item-1' as ItemId, {})],
      ['createItem', 'create', () => SyncBridge.createItem({ id: 'item-1' as ItemId })],
      ['storeItems', 'store', () => SyncBridge.storeItems([])],
      ['mutateMetadata', 'metadata', () => SyncBridge.mutateMetadata({})],
    ] as const)('tells the sink once when %s rejects, and still rejects', async (name, mutationType, call) => {
      await SyncBridge.initialize('test-account')
      sink.onMutationFailed.mockClear()
      mockSyncApi[name].mockRejectedValueOnce(new Error('worker failed'))

      await expect(call()).rejects.toThrow('worker failed')

      expect(sink.onMutationFailed).toHaveBeenCalledExactlyOnceWith({ mutationType })
    })

    it('tells the sink about a change made while there is no worker', async () => {
      sink.onMutationFailed.mockClear()

      await expect(SyncBridge.mutateItem('item-1' as ItemId, {})).rejects.toThrow('SyncBridge not initialized')

      expect(sink.onMutationFailed).toHaveBeenCalledExactlyOnceWith({ mutationType: 'edit' })
    })

    it('forwards proxied method calls with arguments to syncApi when initialized', async () => {
      await SyncBridge.initialize('test-account')

      const person = { id: 'item-2' as ItemId, name: 'Person 2' }
      const person3 = { id: 'item-3' as ItemId, name: 'Person 3' }

      await SyncBridge.mutateItem('item-1' as ItemId, { name: 'Updated' })
      expect(mockSyncApi.mutateItem).toHaveBeenCalledWith('item-1', { name: 'Updated' })

      await SyncBridge.createItem(person)
      expect(mockSyncApi.createItem).toHaveBeenCalledWith(person)

      await SyncBridge.storeItems([person3])
      expect(mockSyncApi.storeItems).toHaveBeenCalledWith([person3])

      await SyncBridge.mutateMetadata({ prayerGoal: 10 })
      expect(mockSyncApi.mutateMetadata).toHaveBeenCalledWith({ prayerGoal: 10 })

      await SyncBridge.flushSync()
      expect(mockSyncApi.flushSync).toHaveBeenCalledTimes(1)

      await SyncBridge.fullResync()
      expect(mockSyncApi.fullResync).toHaveBeenCalledTimes(1)

      const exported = await SyncBridge.exportAllBinaries()
      expect(mockSyncApi.exportAllBinaries).toHaveBeenCalledTimes(1)
      expect(exported).toEqual({ documents: {}, skipped: [] })

      await SyncBridge.retryRecoveryItem('item-1' as ItemId)
      expect(mockSyncApi.retryRecoveryItem).toHaveBeenCalledWith('item-1')

      await SyncBridge.replaceFromServer('item-1' as ItemId)
      expect(mockSyncApi.replaceFromServer).toHaveBeenCalledWith('item-1')

      await SyncBridge.forceOverwriteRecoveryItem('item-1' as ItemId)
      expect(mockSyncApi.forceOverwriteRecoveryItem).toHaveBeenCalledWith('item-1')

      await SyncBridge.forceDeleteRecoveryItem('item-1' as ItemId)
      expect(mockSyncApi.forceDeleteRecoveryItem).toHaveBeenCalledWith('item-1')

      await SyncBridge.dismissRecoveryItem('item-1' as ItemId)
      expect(mockSyncApi.dismissRecoveryItem).toHaveBeenCalledWith('item-1')

      await SyncBridge.updateVaultKey('new-key')
      expect(mockSyncApi.updateVaultKey).toHaveBeenCalledWith('new-key')

    })

    it('handles custom override methods correctly', async () => {
      await SyncBridge.initialize('test-account')

      const incrementSpy = sink.onDataRestored
      const restoreResult = await SyncBridge.restoreFromBinaries({ doc1: 'data' })
      expect(mockSyncApi.restoreFromBinaries).toHaveBeenCalledWith({ doc1: 'data' })
      expect(incrementSpy).toHaveBeenCalledTimes(1)
      expect(restoreResult).toEqual(['doc-1'])

      const onProgress = vi.fn()
      await SyncBridge.reencryptAllItems(onProgress, { belowKeyVersion: '3' })
      expect(mockSyncApi.reencryptAllItems).toHaveBeenCalledWith({ belowKeyVersion: '3' })

      const entries: ManualRecoveryEntry[] = [
        {
          id: 'rec-1',
          itemId: 'item-1' as ItemId,
          reason: 'invalid document',
          detail: { code: 'unspecified' },
          kind: 'pullDecryption',
          createdAt: 123456,
        },
      ]
      mockSyncApi.listRecoveryItems.mockResolvedValueOnce(entries)
      const listResult = await SyncBridge.listRecoveryItems()
      expect(listResult).toEqual(entries)
    })
  })
})

