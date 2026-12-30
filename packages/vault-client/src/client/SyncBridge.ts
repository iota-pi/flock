import { hasVaultKey, reloadKeyringFromStorage, syncKeyringFromServer } from '../keys/vault'
import { handleSessionExpired, getVaultSession, onLateSession } from '../keys/session'
import type { ManualRecoveryEntry } from '../shared/manualRecoveryStore'
import type { MutationType, ReencryptCallOptions, ReencryptResult, ReencryptScope, SyncDiagnostics, VaultDoc, VaultMetadata } from '../shared/types'
import type { SyncApi } from '../worker/syncProtocol'
import { WorkerClosedError, WorkerLifecycleManager, type WorkerShutdownOptions } from './WorkerLifecycleManager'
import { SyncEventProcessor } from './SyncEventProcessor'
import { SyncDOMListeners } from './SyncDOMListeners'
import { attemptSessionRecovery } from '../keys/sessionRecovery'
import { resumePendingReencryption } from '../keys/reencrypt'
import { getOnlineState } from '../utils/onlineStatus'
import { SingleFlightGuard } from '../utils/SingleFlightGuard'
import { noopTelemetry, type SyncStateSink, type SyncTelemetry } from './host'
import { fireAndForget } from '../utils/fireAndForget'
import { checkAlive, untilAborted } from '../utils/abort'
import { createLogger } from '../utils/logger'

const log = createLogger('SyncBridge')

export interface SyncBridgeOptions<TDoc extends VaultDoc, TMeta extends VaultMetadata> {
  /** Creates the app's sync worker (whose entry file calls exposeSyncWorker) */
  createWorker: () => Worker
  sink: SyncStateSink<TDoc, TMeta>
  getAccountId: () => string | null
  telemetry?: SyncTelemetry
  /** Locks the vault, for example after the password was changed on another device */
  lockVault: () => Promise<void>
}

/**
 * Main-thread facade over the sync worker. Apps create one instance with createSyncBridge.
 */
export class SyncBridgeService<TDoc extends VaultDoc = VaultDoc, TMeta extends VaultMetadata = VaultMetadata> {
  private readonly sink: SyncStateSink<TDoc, TMeta>
  private readonly telemetry: SyncTelemetry
  private eventProcessor: SyncEventProcessor<TDoc, TMeta>
  private domListeners: SyncDOMListeners
  private lifecycleManager: WorkerLifecycleManager
  private keyringUpdateGuard = new SingleFlightGuard<void>()
  /** Aborted by a shutdown, which doesn't wait for a keyring update, so one still running stops there */
  private keyringUpdateController = new AbortController()
  private pendingMissingKeyVersions = new Set<string>()
  /** The versions the latest keyring update looked for, so a version it couldn't find isn't retried at once */
  private checkedMissingKeyVersions = new Set<string>()
  private stopLateSessionListener: (() => void) | null = null
  /** Starts in a row that found local data it couldn't open, per account */
  private localDataFailures = new Map<string, number>()

  constructor(private readonly options: SyncBridgeOptions<TDoc, TMeta>) {
    this.sink = options.sink
    this.telemetry = options.telemetry ?? noopTelemetry
    this.eventProcessor = new SyncEventProcessor<TDoc, TMeta>(this.sink, {
      onKeyVersionMissing: kver => {
        fireAndForget(this.handleKeyringUpdate(kver), 'SyncBridge:handleKeyringUpdate')
      },
      onLocalDataUnavailable: details => {
        fireAndForget(this.handleLocalDataUnavailable(details), 'SyncBridge:handleLocalDataUnavailable')
      },
      onTokenRefreshNeeded: () => {
        fireAndForget(this.handleTokenRefresh(), 'SyncBridge:handleTokenRefresh')
      },
      onActivity: () => {
        this.lifecycleManager.recordWorkerActivity()
      },
      onDisplaced: () => {
        this.lifecycleManager.markDisplaced()
      },
    }, this.telemetry)

    this.domListeners = new SyncDOMListeners()

    this.lifecycleManager = new WorkerLifecycleManager({
      createWorker: options.createWorker,
      telemetry: this.telemetry,
      onEvent: event => {
        this.eventProcessor.handleSyncEvent(event)
      },
      onStatusChange: status => {
        this.sink.setSyncStatus(status)
        this.telemetry.setTag('syncStatus', status)
        this.telemetry.addBreadcrumb({
          category: 'sync',
          message: `Sync status changed to ${status}`,
          level: status === 'offline' ? 'warning' : 'info',
        })
      },
      onSyncWarning: warning => {
        if (warning) {
          this.sink.setSyncWarning(warning)
          this.telemetry.addBreadcrumb({
            category: 'sync',
            message: `Sync warning: ${warning}`,
            level: 'warning',
          })
        } else {
          this.sink.clearSyncWarning()
        }
      },
      onFatalError: error => {
        this.sink.setFatalError(error)
      },
      onWorkerLoadFailed: () => {
        this.sink.onWorkerLoadFailed?.()
      },
      getAccountId: options.getAccountId,
      onDisplaced: () => {
        this.sink.onDisplaced?.()
      },
      onReady: () => {
        this.localDataFailures.clear()
      },
      onShutdownCleanup: shutdownOptions => {
        if (!shutdownOptions?.internalRestart) {
          this.telemetry.setUser(null)
          this.eventProcessor.reset()
          this.sink.reset()
          this.domListeners.stop()
          this.stopLateSessionListener?.()
          this.stopLateSessionListener = null
          this.keyringUpdateController.abort()
          this.keyringUpdateController = new AbortController()
          this.keyringUpdateGuard.clear()
          this.pendingMissingKeyVersions.clear()
        }
      },
    })
  }

  /** Listens to the page and to logins from the start of sync until a shutdown, whatever the worker is doing */
  private listen(): void {
    this.stopLateSessionListener ??= onLateSession(() => {
      fireAndForget(this.handleLateSession(), 'SyncBridge:handleLateSession')
    })
    this.domListeners.start({
      setOnlineState: async isOnline => {
        this.telemetry.setTag('online', isOnline)
        this.telemetry.addBreadcrumb({
          category: 'network',
          message: isOnline ? 'Network online' : 'Network offline',
          level: isOnline ? 'info' : 'warning',
        })
        await this.withSyncApi(api => api.setOnlineState(isOnline))
      },
      onReconnect: async () => {
        await this.handleReconnect()
      },
      onVisibilityHidden: () => {
        fireAndForget(this.withSyncApi(api => api.onPageHidden()), 'SyncBridge:onPageHidden')
      },
      onVisibilityChange: (visible, returned) => {
        fireAndForget(this.withSyncApi(api => api.setVisibility(visible, returned)), 'SyncBridge:setVisibility')
      },
      onUserActivity: () => {
        fireAndForget(this.withSyncApi(api => api.reportActivity()), 'SyncBridge:reportActivity')
      },
      onKeyringChange: () => {
        fireAndForget(this.handleKeyringUpdate(), 'SyncBridge:handleKeyringUpdate')
      },
    })
  }

  private reconnectSequence = 0

  private handleReconnect = async (): Promise<void> => {
    this.reconnectSequence += 1
    const currentSeq = this.reconnectSequence
    const account = this.lifecycleManager.getCurrentAccountId()
    if (!account || this.lifecycleManager.isDisplaced()) return

    let recovered = false
    try {
      recovered = await attemptSessionRecovery(account)
    } catch (err) {
      log.warn('Failed to attempt session recovery on reconnect:', err)
    }

    if (
      currentSeq !== this.reconnectSequence ||
      !getOnlineState() ||
      this.lifecycleManager.getCurrentAccountId() !== account
    ) {
      return
    }

    if (recovered) {
      this.sink.clearSyncWarning()
      try {
        await this.withSyncApi(api => api.flushSync())
      } catch (error) {
        log.error('flushSync failed on reconnect:', error)
      }
    }

    try {
      await resumePendingReencryption(this, account)
    } catch (error) {
      log.warn('resumePendingReencryption failed on reconnect:', error)
    }
  }

  /** Catches up once a login that went ahead without the server gets a session (see loginVault) */
  private handleLateSession = async (): Promise<void> => {
    try {
      await this.sendAuthToken(getVaultSession() || null)
    } catch (err) {
      log.warn('Failed to pass the late session to the worker:', err)
    }
    await this.handleKeyringUpdate()
    await this.handleReconnect()
  }

  /**
   * The first time a start can't open local data, the key it needs may just be missing from this
   * tab's keyring: it's fetched from the server, and the next start attempt (which exports the keyring
   * again) uses it. A second failure in a row stops sync and leaves the choice to the user.
   */
  private handleLocalDataUnavailable = async (details: { kver?: string, unpushedChanges: number }) => {
    const accountId = this.lifecycleManager.getCurrentAccountId()
    if (!accountId) return
    const failures = (this.localDataFailures.get(accountId) ?? 0) + 1
    this.localDataFailures.set(accountId, failures)
    if (failures === 1) {
      if (details.kver && !hasVaultKey(details.kver)) {
        try {
          await syncKeyringFromServer(accountId)
        } catch (err) {
          log.warn('Failed to reload the keyring for local data:', err)
        }
      }
      return
    }
    this.localDataFailures.delete(accountId)
    await this.shutdown({ clearLocalData: false })
    this.sink.onLocalDataUnavailable?.({ unpushedChanges: details.unpushedChanges })
  }

  private handleKeyringUpdate = async (kver?: string) => {
    if (kver) {
      this.pendingMissingKeyVersions.add(kver)
    }

    let passwordChanged = false
    do {
      await this.keyringUpdateGuard.run(async () => {
        const currentAccountId = this.lifecycleManager.getCurrentAccountId()
        if (!currentAccountId) {
          this.pendingMissingKeyVersions.clear()
          return
        }
        const { signal } = this.keyringUpdateController
        let result = await reloadKeyringFromStorage()
        if (signal.aborted) return
        if (result.passwordChanged) {
          log.warn('Password changed in another tab/device. Locking vault.')
          this.pendingMissingKeyVersions.clear()
          passwordChanged = true
          return
        }
        const keysToCheck = Array.from(this.pendingMissingKeyVersions)
        this.checkedMissingKeyVersions = new Set(keysToCheck)
        const hasMissingKey = keysToCheck.some(k => !hasVaultKey(k))
        if (hasMissingKey) {
          try {
            await syncKeyringFromServer(currentAccountId)
            // The keys may be another login's by now
            if (signal.aborted) return
            result = await reloadKeyringFromStorage()
          } catch (err) {
            log.warn('Failed to sync keyring from server:', err)
          }
          if (signal.aborted) return
        }
        const { keyringData } = result
        if (result.success && keyringData) {
          await this.withSyncApi(api => api.updateVaultKey(keyringData))
        }
        // Versions still missing stay pending, for the next keyring update (such as on reconnect) to retry
        for (const k of this.pendingMissingKeyVersions) {
          if (hasVaultKey(k)) {
            this.pendingMissingKeyVersions.delete(k)
          }
        }
      })
    } while (!passwordChanged && kver && this.pendingMissingKeyVersions.has(kver) && !this.checkedMissingKeyVersions.has(kver))

    // Callers that joined this run don't see the flag, so only the one that ran it locks.
    if (passwordChanged) {
      await this.options.lockVault()
    }
  }

  private handleTokenRefresh = async () => {
    const hadSession = Boolean(getVaultSession())
    let restored = false
    try {
      if (await handleSessionExpired() === 'unreachable') {
        await this.withSyncApi(api => api.failAuthTokenRefresh())
        return
      }
      const token = getVaultSession() || null
      await this.sendAuthToken(token)
      restored = Boolean(token) && !hadSession
    } catch (err) {
      log.error('Failed to handle token refresh:', err)
      try {
        // Settles the worker's refresh, which would otherwise wait until it timed out
        await this.sendAuthToken(null)
      } catch {
        // Ignore
      }
    }
    // Any request can bring a lost session back, and polling may be paused for it
    if (restored) {
      await this.handleReconnect()
    }
  }

  /**
   * Tells the worker something if there is one, even while it's starting, and does nothing otherwise. A
   * worker that closes before it answers, or that fails to start, counts as not running, because a new
   * one gets the current keyring, session token, online state and visibility as it starts.
   */
  private async withSyncApi(fn: (api: SyncApi) => Promise<void>): Promise<void> {
    const api = this.lifecycleManager.getSyncApi()
    if (!api) return
    const isStarting = this.lifecycleManager.isStarting()
    try {
      await fn(api)
    } catch (error) {
      // A start that fails rejects what was waiting for it, and is reported and retried itself
      if (!isStarting && !(error instanceof WorkerClosedError)) throw error
    }
  }

  private sendAuthToken(token: string | null): Promise<void> {
    return this.withSyncApi(api => api.updateAuthToken(token))
  }

  requestClearOnShutdown(accountId?: string): void {
    this.lifecycleManager.requestClearOnShutdown(accountId)
  }

  isClearingLocalData(): boolean {
    return this.lifecycleManager.isClearingLocalData()
  }

  async ensureReady(): Promise<void> {
    await this.lifecycleManager.ensureReady()
  }

  /**
   * Starts sync for the account in this tab, which takes the account over from any other tab (see
   * "One active tab" in docs/sync-design.md)
   */
  initialize(accountId: string): Promise<void> {
    this.telemetry.setUser(accountId)
    this.telemetry.setTag('accountId', accountId)
    // First, so that nothing that changes from here on is missed: the start reads the keyring and session later
    this.listen()
    return this.lifecycleManager.initialize(accountId)
  }

  /** Whether another tab took over the account, so sync has stopped here until `takeOverHere` */
  isDisplaced(): boolean {
    return this.lifecycleManager.isDisplaced()
  }

  /**
   * Takes the account back from the tab that displaced this one. While displaced, this tab heard no
   * key rotation or password change, so the keyring is read again from storage first. If it no longer
   * opens, the password changed elsewhere: the vault is locked instead, as for any password change.
   */
  async takeOverHere(accountId: string): Promise<void> {
    const result = await reloadKeyringFromStorage()
    if (result.passwordChanged) {
      log.warn('Password changed while another tab had the account. Locking vault.')
      await this.options.lockVault()
      return
    }
    await this.initialize(accountId)
  }

  /**
   * Stops sync, clearing what the app shows before it returns. Nothing may be awaited before that: a
   * lock relies on it to hide the data, and a login meanwhile would join the worker being stopped.
   */
  shutdown(options?: WorkerShutdownOptions): Promise<void> {
    return this.lifecycleManager.shutdown(options)
  }

  private async execute<T>(fn: (api: SyncApi) => Promise<T>): Promise<T> {
    const api = await this.lifecycleManager.ensureReady()
    return fn(api)
  }

  /** Calls the worker's method of the same name once it's ready */
  private forward<K extends keyof SyncApi>(name: K): SyncApi<TDoc, TMeta>[K] {
    const call = (...args: unknown[]) => this.execute(api => (api[name] as (...a: unknown[]) => Promise<unknown>)(...args))
    return call as SyncApi<TDoc, TMeta>[K]
  }

  /**
   * Forwards a change by the user, telling the app if the call rejects (such as when the worker isn't
   * running, or closes before it answers). The worker reports the failures it handles itself with
   * `mutationFailed` events.
   */
  private forwardMutation<K extends 'mutateItem' | 'createItem' | 'storeItems' | 'mutateMetadata'>(
    name: K,
    mutationType: MutationType,
  ): SyncApi<TDoc, TMeta>[K] {
    const forwarded = this.forward(name) as (...args: unknown[]) => Promise<unknown>
    const call = async (...args: unknown[]) => {
      try {
        return await forwarded(...args)
      } catch (error) {
        this.eventProcessor.reportMutationFailure({ mutationType })
        throw error
      }
    }
    return call as SyncApi<TDoc, TMeta>[K]
  }

  readonly mutateItem = this.forwardMutation('mutateItem', 'edit')
  readonly createItem = this.forwardMutation('createItem', 'create')
  readonly storeItems = this.forwardMutation('storeItems', 'store')
  readonly mutateMetadata = this.forwardMutation('mutateMetadata', 'metadata')
  readonly exportAllBinaries = this.forward('exportAllBinaries')
  readonly flushSync = this.forward('flushSync')
  readonly fullResync = this.forward('fullResync')
  readonly pushSnapshots = this.forward('pushSnapshots')
  readonly getUnsyncedChanges = this.forward('getUnsyncedChanges')
  readonly retrySave = this.forward('retrySave')
  readonly checkDataVersion = this.forward('checkDataVersion')
  readonly retryRecoveryItem = this.forward('retryRecoveryItem')
  readonly replaceFromServer = this.forward('replaceFromServer')
  readonly forceOverwriteRecoveryItem = this.forward('forceOverwriteRecoveryItem')
  readonly forceDeleteRecoveryItem = this.forward('forceDeleteRecoveryItem')
  readonly recreateOversizedItem = this.forward('recreateOversizedItem')
  readonly dismissRecoveryItem = this.forward('dismissRecoveryItem')
  readonly updateVaultKey = this.forward('updateVaultKey')

  listRecoveryItems(): Promise<ManualRecoveryEntry[]> {
    return this.execute(async api => {
      const entries = await api.listRecoveryItems()
      this.eventProcessor.setRecoveryEntries(entries)
      return entries
    })
  }

  subscribeRecoveryItems(listener: (entries: ManualRecoveryEntry[]) => void): () => void {
    return this.eventProcessor.subscribeRecoveryItems(listener)
  }

  restoreFromBinaries(documents: Partial<Record<string, string>>): Promise<string[]> {
    return this.execute(async api => {
      const result = await api.restoreFromBinaries(documents)
      this.sink.onDataRestored?.()
      return result
    })
  }

  /**
   * Deletes this device's local data for the account and starts sync again, which downloads it from
   * the server. Changes that weren't pushed are lost: only call this once the user has confirmed.
   */
  async discardLocalDataAndRestart(accountId: string): Promise<void> {
    this.localDataFailures.delete(accountId)
    await this.shutdown({ clearLocalData: true, accountId })
    await this.initialize(accountId)
  }

  reencryptAllItems(
    onProgress: (done: number, total: number) => void,
    options: ReencryptCallOptions & ReencryptScope,
  ): Promise<ReencryptResult> {
    return this.execute(api => this.callReencryption(api, options, async () => {
      const unsubscribe = this.eventProcessor.subscribeReencryptProgress(onProgress)
      try {
        return await api.reencryptAllItems({ belowKeyVersion: options.belowKeyVersion })
      } finally {
        unsubscribe()
      }
    }))
  }

  /** Catches the device up as a re-encryption does first, without rewriting anything. Rejects if it can't. */
  prepareReencryption(options: ReencryptCallOptions = {}): Promise<void> {
    return this.execute(api => this.callReencryption(api, options, () => api.prepareReencryption()))
  }

  /** Stops the re-encryption in flight and clears what it has queued */
  cancelReencryption(): Promise<void> {
    return this.execute(api => api.cancelReencryption())
  }

  /** What the worker's session is waiting on, for a migration app to report when it stalls */
  getSyncDiagnostics(): Promise<SyncDiagnostics> {
    return this.execute(api => api.getSyncDiagnostics())
  }

  /** Cancels the worker's run when `options.signal` aborts */
  private async callReencryption<T>(
    api: SyncApi,
    { signal }: ReencryptCallOptions,
    call: () => Promise<T>,
  ): Promise<T> {
    checkAlive(signal, true, 'Re-encryption cancelled')
    const onAbort = () => {
      api.cancelReencryption().catch(error => log.warn('Failed to cancel re-encryption', error))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const pending = call()
      return await (signal ? untilAborted(pending, signal) : pending)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export function createSyncBridge<TDoc extends VaultDoc, TMeta extends VaultMetadata>(
  options: SyncBridgeOptions<TDoc, TMeta>,
): SyncBridgeService<TDoc, TMeta> {
  return new SyncBridgeService(options)
}
