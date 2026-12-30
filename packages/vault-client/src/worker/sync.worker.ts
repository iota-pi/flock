/// <reference lib="webworker" />
import * as Comlink from 'comlink'
import * as Automerge from '@automerge/automerge/slim'

import type { InitRepoOptions, SyncApi } from './syncProtocol'
import { ClientEventHub, type ClientEvent } from './SyncEventHub'

import type { ReencryptScope, VaultDoc, VaultMetadata } from '../shared/types'
import { Keyring } from '../keys/Keyring'
import { setApiAuthToken } from '../keys/runtime'
import { SingleFlightGuard } from '../utils/SingleFlightGuard'
import type { ItemId } from '@vault/shared'
import { SyncWorkerContext, type SyncSessionConfig } from './SyncWorkerContext'
import { SyncApiClient } from './SyncApiClient'
import { ItemSubscriptions } from './ItemSubscriptions'
import { exportAllBinaries, restoreFromBinaries, type RepoDoc } from './docStore'
import { configureVaultEndpoint, initVaultTrpcClient } from '../keys/vaultTrpcClient'
import { configureVaultStorageNames, type VaultStorageNames } from '../shared/storageNames'
import { getTrackedFetch } from '../keys/trackedFetch'
import { createLogger } from '../utils/logger'
import { AbortError, withTimeout } from '../utils/abort'
import { fireAndForget } from '../utils/fireAndForget'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { automergeWasmUrl } from '../shared/automergeWasm'

const log = createLogger('SyncWorker')

/** Everything the host app supplies to the sync worker (see exposeSyncWorker) */
export interface SyncWorkerConfig extends SyncSessionConfig {
  /** Vault API base URL */
  endpoint: string
  storageNames: VaultStorageNames
}

const NOT_INITIALIZED_MESSAGE = 'SyncWorker not initialized. Call initRepo first.'

let globalEventPort: MessagePort | null = null

/** Reports an error to the main thread. Returns whether it was sent. */
function forwardWorkerError(errorData: { message: string; stack?: string; name?: string }): boolean {
  if (!globalEventPort) return false
  try {
    globalEventPort.postMessage({
      type: 'workerError',
      error: errorData,
    })
    return true
  } catch (e) {
    log.error('Failed to post workerError to globalEventPort:', e)
    return false
  }
}

function installWorkerListeners(): void {
  self.addEventListener('error', (event: ErrorEvent) => {
    const errorObj = event.error instanceof Error ? event.error : null
    const errorData = {
      message: event.message || errorObj?.message || 'Sync Worker Error',
      stack: errorObj?.stack,
      name: errorObj?.name || 'WorkerError',
    }
    // An uncaught exception leaves the worker running. Left uncancelled, the event also fires on the
    // main thread's Worker, whose health monitor takes it for a crash and terminates the worker
    // without a clean shutdown. Once it has been reported it is cancelled; errors that can't be
    // reported still reach the main thread.
    if (forwardWorkerError(errorData)) {
      event.preventDefault()
    }
  })

  self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason
    const isError = reason instanceof Error
    const errorData = {
      message: isError ? reason.message : String(reason),
      stack: isError ? reason.stack : undefined,
      name: isError ? reason.name : 'UnhandledRejection',
    }
    forwardWorkerError(errorData)
  })

  self.addEventListener('message', ev => {
    if (ev.data && ev.data.type === 'EVENT_PORT') {
      globalEventPort = ev.data.port
    }
  })
}

/**
 * Runs one session: one `initRepo`, until a shutdown or another tab taking over. The main thread starts
 * a new worker for the next one, so no state has to be reset between sessions.
 */
export class SyncWorker implements SyncApi {
  private _context: SyncWorkerContext | null = null
  /** Resolves with the context once `initRepo` finishes. Rejects if it fails, or the session ends first. */
  private readonly ready = createReady()
  private hasStarted = false
  private isShutDown = false
  private readonly clientEventHub = new ClientEventHub()
  private readonly subscriptions = new ItemSubscriptions(
    () => this.context.services.docs,
    (itemId, doc) => this.handleItemChange(itemId, doc),
  )

  private readonly tokenRefresh = new SingleFlightGuard<string | null>()
  /** Settles the refresh in flight with the token the main thread sends (or null), or fails it */
  private settleTokenRefresh: ((result: string | null | Error) => void) | null = null
  private readonly keyring = new Keyring()
  /** The settings the session's context is built with */
  private readonly sessionConfig: SyncSessionConfig

  constructor(config: SyncWorkerConfig) {
    const { endpoint, storageNames, ...sessionConfig } = config
    this.sessionConfig = sessionConfig
  }

  /**
   * Asks the main thread for a new session token, which arrives through `updateAuthToken`.
   * Concurrent requests share one round trip.
   */
  requestAuthTokenRefresh = (): Promise<string | null> =>
    this.tokenRefresh.run(() => withTimeout(SYNC_TIMEOUTS.tokenRefresh, signal => new Promise<string | null>((resolve, reject) => {
      signal.addEventListener('abort', () => {
        log.warn('Token refresh timed out waiting for main thread')
        this.failTokenRefresh('Timed out waiting for the main thread to refresh the session')
      }, { once: true })
      this.settleTokenRefresh = result => (result instanceof Error ? reject(result) : resolve(result))
      this.clientEventHub.emit({ type: 'tokenRefreshNeeded' })
    })))

  private resolveTokenRefresh(result: string | null | Error): void {
    const settle = this.settleTokenRefresh
    this.settleTokenRefresh = null
    settle?.(result)
  }

  /**
   * Fails the refresh in flight with a network error, because nothing has been said about the session.
   * Requests then retry as they do in any outage, where a missing token would pause polling.
   */
  private failTokenRefresh(message: string): void {
    const error = new Error(message)
    error.name = 'NetworkError'
    this.resolveTokenRefresh(error)
  }

  /** Runs `fn` with the session's context, waiting for `initRepo` if it's still running */
  private async withContext<T>(fn: (ctx: SyncWorkerContext) => Promise<T> | T): Promise<T> {
    const context = await this.ready.promise
    if (this.isShutDown) {
      throw new Error(NOT_INITIALIZED_MESSAGE)
    }
    return fn(context)
  }

  /** The current context, for synchronous callbacks that only run once a session exists */
  private get context(): SyncWorkerContext {
    if (!this._context) throw new Error(NOT_INITIALIZED_MESSAGE)
    return this._context
  }

  /** Stops taking calls: they reject, including those waiting for `initRepo` */
  private endSession(): void {
    this.isShutDown = true
    this.ready.reject(new Error(NOT_INITIALIZED_MESSAGE))
    this.resolveTokenRefresh(null)
    this.subscriptions.clear()
  }

  private subscribeClientEvents({ statusManager }: SyncWorkerContext): void {
    this.clientEventHub.subscribe((event: ClientEvent) => {
      switch (event.type) {
        case 'startRequest':
          statusManager.startRequest()
          break
        case 'finishRequest':
          statusManager.finishRequest()
          break
        case 'quotaExceeded':
          statusManager.setQuotaExceeded(true)
          break
        case 'quotaResolved':
          statusManager.setQuotaExceeded(false)
          break
        case 'snapshotFailed':
          statusManager.setSnapshotFailed()
          break
      }
    })
  }

  private async initializeAccountSession(context: SyncWorkerContext): Promise<void> {
    await context.initialize()
    // A shutdown during initialization has stopped the context, which mustn't be brought back to life
    this.assertNotShutDown()
    const { indexManager, accountSettings } = context.services

    const localItemIds = await indexManager.listItemIds()
    this.assertNotShutDown()
    this.subscriptions.update(localItemIds)
    this.clientEventHub.emit({
      type: 'indexUpdated',
      itemIds: localItemIds.filter(id => !accountSettings.isSettingsDoc(id)),
    })
  }

  private assertNotShutDown(): void {
    if (this.isShutDown) {
      throw new AbortError('The sync worker was shut down during initialization')
    }
  }

  async initRepo(
    accountId: string,
    vaultKey: string,
    options?: InitRepoOptions,
  ) {
    if (this.hasStarted || this.isShutDown) {
      throw new Error('A sync worker runs only one session. Start a new worker for another.')
    }
    this.hasStarted = true

    try {
      if (globalEventPort) {
        this.clientEventHub.setExternalPort(globalEventPort)
      }
      initVaultTrpcClient(getTrackedFetch(
        () => this.clientEventHub.emit({ type: 'startRequest' }),
        () => this.clientEventHub.emit({ type: 'finishRequest' }),
      ))
      if (options?.authToken !== undefined) {
        setApiAuthToken(options.authToken || '')
      }
      await this.keyring.load(vaultKey)
      await Automerge.initializeWasm(automergeWasmUrl)
      // A shutdown before there's a context has nothing to stop, so one mustn't start after it
      this.assertNotShutDown()

      const context = new SyncWorkerContext({
        accountId,
        clientEventHub: this.clientEventHub,
        apiClient: new SyncApiClient({ refreshAuthToken: () => this.requestAuthTokenRefresh() }),
        onDocumentReceived: itemId => this.subscriptions.subscribe([itemId]),
        onDocChanged: (itemId, doc) => this.subscriptions.handleChange(itemId, doc),
        onIndexUpdated: itemIds => {
          if (!this.isShutDown) this.subscriptions.update(itemIds)
        },
        // The context has already stopped itself, and the main thread closes this worker
        onDisplaced: () => this.endSession(),
        ...this.sessionConfig,
        keys: this.keyring,
        localKeys: this.keyring,
      })
      this._context = context
      this.subscribeClientEvents(context)

      await this.initializeAccountSession(context)

      this.ready.resolve(context)
    } catch (err) {
      this.ready.reject(err)
      throw err
    }
  }

  setOnlineState = (isOnline: boolean) =>
    this.withContext(ctx => {
      ctx.setOnlineState(isOnline)
      ctx.statusManager.onOnlineStateChange()
    })

  /**
   * Sends a subscribed item's state to the app. The engine keeps the index: local edits through
   * `ItemOperations`, and other devices' changes through the puller and the manifest hydrator.
   */
  private handleItemChange(id: ItemId, doc: RepoDoc): void {
    const { accountSettings, docStore } = this.context.services
    if (accountSettings.isSettingsDoc(id)) {
      accountSettings.handleSettingsDoc(doc)
      return
    }
    const item = docStore.decodeSnapshot(id, doc)
    if (item?.deleted) {
      this.subscriptions.unsubscribe(id)
    }
    this.clientEventHub.emit({ type: 'itemUpdated', id, item })
  }

  // Sync API Pass-through Delegation
  bootstrapItems = () =>
    this.withContext(ctx => ctx.bootstrapItems())

  mutateItem = (id: ItemId, changes: Partial<VaultDoc>) =>
    this.withContext(ctx => ctx.services.itemOperations.mutateItem(id, changes))

  createItem = (item: VaultDoc) =>
    this.withContext(ctx => ctx.services.itemOperations.createItem(item))

  storeItems = (items: VaultDoc[]) =>
    this.withContext(ctx => ctx.services.itemOperations.saveItems(items))

  mutateMetadata = (changes: Partial<VaultMetadata>) =>
    this.withContext(ctx => ctx.services.accountSettings.mutate(changes))

  exportAllBinaries = () =>
    this.withContext(ctx => exportAllBinaries(ctx.services.docStore, ctx.services.indexManager))

  /** Rejects if any of the backup's items couldn't be restored, having restored the rest */
  restoreFromBinaries = (documents: Partial<Record<string, string>>) =>
    this.withContext(async ctx => {
      const { docStore, indexManager, changeOutbox, manifestSyncManager, orchestrator } = ctx.services
      const { restored, failed, leftOut } = await restoreFromBinaries(
        docStore,
        documents,
        indexManager,
        itemId => changeOutbox.mark(itemId),
      )
      // Each is pending already. This also asks for their snapshots, which need the docs to be stored.
      await ctx.markRestored(restored)
      if (failed.length > 0 || leftOut.length > 0) {
        // The server may have them, and sync fetches what the index doesn't list
        log.warn('Items in the backup were not restored', { failed, leftOut })
        manifestSyncManager.request()
        orchestrator.flush()
      }
      if (failed.length > 0) {
        throw new Error(`Failed to restore ${failed.length} of ${failed.length + restored.length} items`)
      }
      return restored
    })

  flushSync = (): Promise<void> =>
    this.withContext(ctx => ctx.services.orchestrator.flush())

  fullResync = () =>
    this.withContext(ctx => ctx.fullResync())

  pushSnapshots = () =>
    this.withContext(ctx => ctx.services.snapshotPusher.flushPendingSnapshots())

  onPageHidden = (): Promise<void> =>
    this.withContext(ctx => ctx.onPageHidden())

  getUnsyncedChanges = () =>
    this.withContext(ctx => ctx.getUnsyncedChanges())

  retrySave = () =>
    this.withContext(ctx => ctx.retrySave()).catch(() => ({
      success: false,
      error: 'Sync worker not initialized',
    }))

  checkDataVersion = () =>
    this.withContext(ctx => ctx.services.dataVersionTracker.checkStatus())

  replaceFromServer = (itemId: ItemId) =>
    this.withContext(ctx => ctx.services.itemRecoveryService.replaceFromServer(itemId))

  retryRecoveryItem = (itemId: ItemId) =>
    this.withContext(ctx => ctx.services.itemRecoveryService.retryRecoveryItem(itemId))

  forceOverwriteRecoveryItem = (itemId: ItemId) =>
    this.withContext(ctx => ctx.services.itemOperations.forceOverwriteRecoveryItem(itemId))

  forceDeleteRecoveryItem = (itemId: ItemId) =>
    this.withContext(ctx => ctx.services.itemOperations.forceDeleteRecoveryItem(itemId))

  recreateOversizedItem = (itemId: ItemId): Promise<ItemId> =>
    this.withContext(ctx => ctx.services.itemRecoveryService.recreateOversizedItem(itemId))

  dismissRecoveryItem = (itemId: ItemId) =>
    this.withContext(ctx => ctx.services.recoveryManager.unquarantine(itemId))

  listRecoveryItems = () =>
    this.withContext(ctx => ctx.services.recoveryManager.listRecoveryItems())

  /**
   * Loads the keys, which are in use once this resolves. It doesn't wait for a session that is starting,
   * since the main thread handles no other keyring change until it gets the answer. That session is told
   * once it can be; one that fails to start has nothing to retry.
   */
  updateVaultKey = async (vaultKey: string) => {
    await this.keyring.load(vaultKey)
    fireAndForget(this.withContext(ctx => ctx.onKeyringUpdated()), 'SyncWorker:onKeyringUpdated', error => {
      log.debug('No session to tell about the new keys', error)
    })
  }

  /**
   * Makes `token` the worker's session token, which every request sends. It is kept only in memory:
   * on disk it would outlive the tab, and a copy of the device's storage could make authenticated
   * writes until the session expired.
   */
  updateAuthToken = async (token: string | null): Promise<void> => {
    setApiAuthToken(token || '')
    this.resolveTokenRefresh(token)
  }

  /** Tells the worker the main thread couldn't reach the server to refresh the session */
  failAuthTokenRefresh = async (): Promise<void> => {
    this.failTokenRefresh('The server could not be reached to refresh the session')
  }

  reencryptAllItems = (options: ReencryptScope) =>
    this.withContext(async ctx => {
      const result = await ctx.services.snapshotRewriter.request({
        ...options,
        onProgress: (done, total) => {
          this.clientEventHub.emit({ type: 'reencryptProgress', done, total })
        },
      })
      // After a rotation, the device storage key moves to the new active data key too
      await ctx.rewrapDeviceKey()
      return result
    })

  prepareReencryption = () =>
    this.withContext(ctx => ctx.services.snapshotRewriter.prepare())

  cancelReencryption = () =>
    this.withContext(ctx => ctx.services.snapshotRewriter.cancel())

  getSyncDiagnostics = () =>
    this.withContext(ctx => ctx.getSyncDiagnostics())

  setVisibility = (visible: boolean, returned?: boolean) =>
    this.withContext(ctx => ctx.setVisibility(visible, returned))

  reportActivity = () =>
    this.withContext(ctx => ctx.reportActivity())

  /** Doesn't wait for a session, so a worker that is slow to start isn't taken for a hung one */
  ping = async (): Promise<void> => {}

  async shutdown(options?: { clearLocalData?: boolean }) {
    setApiAuthToken('')
    this.endSession()
    await this._context?.shutdown(options)
  }
}

function createReady(): PromiseWithResolvers<SyncWorkerContext> {
  const ready = Promise.withResolvers<SyncWorkerContext>()
  // Callers that wait on it still see the rejection. Without one, a rejection nobody waits for
  // (a failed initRepo or a shutdown before it) would be reported as an unhandled worker error.
  ready.promise.catch(() => {})
  return ready
}

/**
 * Starts the sync worker. Call this from the app's worker entry file, which lets the app's bundler
 * resolve the Automerge wasm and bundle the app's codec into the worker.
 */
export function exposeSyncWorker(config: SyncWorkerConfig): void {
  configureVaultStorageNames(config.storageNames)
  configureVaultEndpoint(config.endpoint)
  installWorkerListeners()
  Comlink.expose(new SyncWorker(config))
}
