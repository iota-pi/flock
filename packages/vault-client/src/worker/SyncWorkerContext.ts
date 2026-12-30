import type { StoredDoc } from './docStore/AutomergeDocStore'
import { IndexStore } from './stores/IndexStore'
import { SyncLogDatabase } from './stores/SyncLogDatabase'
import type { PendingMark } from './stores/itemSyncRecords'
import type { ClientEventHub } from './SyncEventHub'
import { SyncStatusManager } from './SyncStatusManager'
import { SyncProgressTracker } from './SyncProgressTracker'
import { countStuckItems } from './stuckItems'
import { hasFinishedSyncReset, resetSyncState } from './syncReset'
import { LastSyncedStore } from './stores/LastSyncedStore'
import { toVaultItemIdFromAutomergeId, isIndexDocument, type DocumentId } from './utils/automerge'
import type { ItemId } from '@vault/shared'
import { ServiceLifecycleManager, type ServiceRegistration } from './ServiceLifecycleManager'
import type { SyncApiClient } from './SyncApiClient'
import { MigrationRequiredError, readDeviceDataVersion } from './DataVersionTracker'
import { fireAndForget } from '../utils/fireAndForget'
import { ForegroundTracker } from './ForegroundTracker'
import { ActiveTabLock } from './ActiveTabLock'
import { SyncSessionState } from './SyncSessionState'
import { SyncSignals } from './SyncSignals'
import type { LayerContext } from './layers/layerContext'
import { buildStorageLayer, type StorageLayer } from './layers/storageLayer'
import { buildInboundLayer, type InboundLayer } from './layers/inboundLayer'
import { buildOutboundLayer, type OutboundLayer } from './layers/outboundLayer'
import { buildSnapshotLayer, type SnapshotLayer } from './layers/snapshotLayer'
import { buildPollingLayer, type PollingLayer } from './layers/pollingLayer'
import { buildRecoveryLayer, type RecoveryLayer } from './layers/recoveryLayer'
import { DEFAULT_SYNC_DOMAIN, type LegacyHooks, type SyncDomain } from './domain'
import { withSettingsDocPassthrough, type AccountSettings } from './AccountSettings'
import { getVaultStorageNames } from '../shared/storageNames'
import { AbortError, untilAborted, withTimeout } from '../utils/abort'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { DSK_KEY, openLocalStorage, type LocalStorage } from './localEncryption/openLocalStorage'
import { LocalCipher, LocalDataUnreadableError, LocalKeyUnavailableError } from './localEncryption/LocalCipher'
import type { KeyProvider, LocalKeyWrapper } from '../keys/Keyring'
import { createLogger } from '../utils/logger'
import { isQuotaError } from '../utils/storageQuota'
import type { RetrySaveResult } from './syncProtocol'
import { createSyncMetadataStore } from '../shared/syncMetadataStorage'
import type { KeyValueStore } from '../utils/KeyValueStore'
import type { SyncDiagnostics, UnpushedChanges, UnsyncedChanges } from '../shared/types'

const log = createLogger('SyncWorkerContext')

/** The host app's settings, which every session's context is built with (see SyncWorkerConfig) */
export interface SyncSessionConfig {
  /** The app's document codec and hooks. Defaults to passing documents through untouched. */
  domain?: SyncDomain
  /**
   * The lowest level of local data this app reads (see `SyncDomain.dataVersion`). Below it, if the
   * device holds any data for the account, sync doesn't start: the worker emits `migrationRequired`
   * and `initRepo` rejects with `MigrationRequiredError`, so the app can send the user to its
   * migration app. Leave it unset in the migration app itself.
   */
  minDataVersion?: number
  /**
   * Whether the device holds the account's data in a layout the app no longer reads. Checked with
   * `minDataVersion` for devices with no data in the current layout.
   */
  hasLegacyLocalData?: (accountId: string) => Promise<boolean>
  /**
   * The app's data version (`SyncDomain.dataVersion`) at which local data is sealed. The device's
   * recorded level stays below it until its storage is sealed and the plaintext stores are retired.
   */
  sealedDataVersion?: number
  /** Code for data in older formats and layouts (see LegacyHooks). Only an app's migration app passes it. */
  legacy?: LegacyHooks
}

/**
 * Slim configuration for SyncWorkerContext.
 * All stores and managers are constructed internally; only primitive inputs and
 * optional callback bridges back to the Comlink layer are accepted here.
 */
export interface SyncWorkerContextConfig extends SyncSessionConfig {
  accountId: string
  clientEventHub: ClientEventHub
  /**
   * Called once another tab has taken over the account and this session has stopped (see "One active
   * tab" in docs/sync-design.md). The context has already emitted `displaced` to the app.
   */
  onDisplaced?: () => void
  /**
   * Called when a document arrives from the network, as a new document or a message
   * pulled for it, so the Comlink layer can subscribe to its changes
   */
  onDocumentReceived?: (itemId: ItemId) => void
  /** Called with an item's doc whenever it changes or is added, but not when it loads */
  onDocChanged?: (itemId: ItemId, doc: StoredDoc) => void
  /**
   * Called with every indexed document ID, including the settings document, which the
   * `indexUpdated` event sent to the app leaves out.
   */
  onIndexUpdated?: (itemIds: ItemId[]) => void
  /** The client every component calls the server through, so they share its token refresh */
  apiClient: SyncApiClient
  /** The account's data keys */
  keys: KeyProvider
  /**
   * Wraps the device storage key, which seals this device's local data (see docs/local-encryption.md,
   * Part 2). Without it (tests), local data is plaintext.
   */
  localKeys?: LocalKeyWrapper
}

/** The components `initialize` builds once local storage is open */
export interface SyncWorkerServices extends
  StorageLayer, InboundLayer, OutboundLayer, SnapshotLayer, PollingLayer, RecoveryLayer {
  activeTabLock: ActiveTabLock
  foregroundTracker: ForegroundTracker
  syncProgress: SyncProgressTracker
}

export class SyncWorkerContext {
  public readonly accountId: string
  public readonly clientEventHub: ClientEventHub
  public readonly apiClient: SyncApiClient
  public readonly domain: SyncDomain
  /** Online and shutdown state, shared by every component of this session */
  public readonly session = new SyncSessionState()
  /** Works out the sync status the app shows */
  public readonly statusManager: SyncStatusManager
  public readonly lifecycle = new ServiceLifecycleManager<{ clearLocalData?: boolean }>('SyncWorkerContext')
  /** How this session stores local data, once `initialize` has opened it */
  public localStorageState: Pick<LocalStorage, 'mode' | 'retired'> | null = null

  /**
   * The session's one connection to the account's sync metadata, opened by the first read. Closed as the
   * session stops, or by `initialize` if it fails before there is anything to stop.
   */
  private readonly syncMetadata: KeyValueStore
  private _services: SyncWorkerServices | null = null
  private isStopped = false
  private hasLocalDataAtStart = false
  /** Documents whose sealed records failed to decrypt this session, each reported once */
  private readonly unreadableDocuments = new Set<string>()
  /** The sealed database, whose `meta` store holds the wrapped device storage key */
  private sealedStorage: LocalStorage['storage'] | null = null
  private readonly config: SyncWorkerContextConfig

  constructor(config: SyncWorkerContextConfig) {
    this.config = config
    this.accountId = config.accountId
    this.clientEventHub = config.clientEventHub
    const domain = config.domain ?? DEFAULT_SYNC_DOMAIN
    this.domain = { ...domain, codec: withSettingsDocPassthrough(domain.codec, config.accountId) }
    this.apiClient = config.apiClient
    this.syncMetadata = createSyncMetadataStore(config.accountId)
    this.statusManager = new SyncStatusManager(config.clientEventHub, this.session)
  }

  /** The components `initialize` builds. Throws before local storage has been opened. */
  get services(): SyncWorkerServices {
    if (!this._services) {
      throw new Error('SyncWorkerContext has not been initialized')
    }
    return this._services
  }

  /** Creates the doc storage and every component that takes it, once local storage is open */
  private createComponents(local: LocalStorage): void {
    this.localStorageState = { mode: local.mode, retired: local.retired }
    this.sealedStorage = local.mode === 'sealed' ? local.storage : null
    const services = this.createServices(local)
    this._services = services
    this.registerLifecycleServices(services)
  }

  /**
   * Builds the components a layer at a time, in the order data flows through them, so each layer takes
   * the earlier ones it needs. The events that point back up that order go through `signals`, bound
   * once every component exists.
   */
  private createServices(local: LocalStorage): SyncWorkerServices {
    const { accountId, clientEventHub, config } = this
    const signals = new SyncSignals()
    const context: LayerContext = {
      accountId,
      syncMetadata: this.syncMetadata,
      session: this.session,
      clientEventHub,
      apiClient: this.apiClient,
      keys: config.keys,
      domain: this.domain,
      legacy: this.legacy,
      signals,
      onKeyVersionMissing: kver => clientEventHub.emit({ type: 'keyVersionMissing', kver }),
    }

    const activeTabLock = new ActiveTabLock(accountId, { onDisplaced: () => this.onDisplaced() })
    const foregroundTracker = new ForegroundTracker({
      // The page reports a hidden tab once the session is ready
      isVisible: true,
      onActivity: () => signals.raise.activity(),
    })
    const syncProgress = new SyncProgressTracker({
      eventHub: clientEventHub,
      store: new LastSyncedStore(this.syncMetadata),
      countUnpushedChanges: () => this.countUnpushedChanges(),
    })

    const storage = buildStorageLayer(context, {
      local,
      isLocallyUnreadable: documentId => this.unreadableDocuments.has(documentId),
      onDocChanged: config.onDocChanged,
      onIndexUpdated: config.onIndexUpdated,
    })
    const inbound = buildInboundLayer(context, {
      ...storage,
      foregroundTracker,
      onItemApplied: itemId => this.notifyDocumentReceived(itemId),
      onHealingChange: isHealing => this.statusManager.setDegradedPull(isHealing),
    })
    const outbound = buildOutboundLayer(context, { ...storage, ...inbound, syncProgress })
    const snapshots = buildSnapshotLayer(context, { ...storage, ...inbound, ...outbound })
    const polling = buildPollingLayer(context, {
      ...storage,
      ...inbound,
      ...outbound,
      ...snapshots,
      foregroundTracker,
      onPollResult: outcome => {
        this.statusManager.handlePollResult(outcome)
        syncProgress.onPollResult(outcome)
      },
      maxDeviceVersion: this.maxDeviceVersion(storage.accountSettings),
    })
    const recovery = buildRecoveryLayer(context, {
      ...storage,
      ...inbound,
      ...outbound,
      ...snapshots,
      ...polling,
      onLocalCopyDiscarded: documentId => this.unreadableDocuments.delete(documentId),
    })

    const services: SyncWorkerServices = {
      activeTabLock,
      foregroundTracker,
      syncProgress,
      ...storage,
      ...inbound,
      ...outbound,
      ...snapshots,
      ...polling,
      ...recovery,
    }
    bindSignals(signals, services)
    return services
  }

  /** The migration app's legacy hooks, or none */
  private get legacy(): LegacyHooks {
    return this.config.legacy ?? {}
  }

  /** Whether a device this session can start on may not have reset its sync state (see `syncResetDataVersion`) */
  private get needsSyncReset(): boolean {
    const { minDataVersion } = this.config
    const { syncResetDataVersion } = this.legacy
    return syncResetDataVersion !== undefined && (minDataVersion ?? 0) < syncResetDataVersion
  }

  /**
   * Caps the recorded device level below the sealed level until this session's storage is sealed and
   * no plaintext stores are left, so a device on the quota fallback or the password-derived-key guard
   * isn't recorded as migrated. Caps it below the sync reset level until the reset has finished and,
   * with `uploadHeadlessSnapshots`, until the headless snapshots have been uploaded again.
   *
   * With a legacy settings source, records no level at all while synced keys are left in local
   * metadata. Moving them can fail without failing the sync, and the main app doesn't move them, so
   * a device recorded as migrated with keys left would never sync them.
   */
  private maxDeviceVersion(accountSettings: AccountSettings): (() => Promise<number>) | undefined {
    const { sealedDataVersion } = this.config
    const resetDataVersion = this.needsSyncReset ? this.legacy.syncResetDataVersion : undefined
    const migratesLegacySettings = this.legacy.legacySettings !== undefined
    if (sealedDataVersion === undefined && resetDataVersion === undefined && !migratesLegacySettings) return undefined
    return async () => {
      if (migratesLegacySettings && await accountSettings.hasLocalSyncedKeys()) {
        return 0
      }
      const state = this.localStorageState
      if (sealedDataVersion !== undefined && !(state?.mode === 'sealed' && state.retired)) {
        return sealedDataVersion - 1
      }
      if (resetDataVersion !== undefined && !await hasFinishedSyncReset(this.accountId, this.syncMetadata)) {
        return resetDataVersion - 1
      }
      // Called only once the components exist
      const { level4Migration } = this.services
      if (resetDataVersion !== undefined && level4Migration && !level4Migration.hasUploadedHeadlessSnapshots()) {
        return resetDataVersion - 1
      }
      return Number.POSITIVE_INFINITY
    }
  }

  private notifyDocumentReceived(itemId: ItemId): void {
    if (itemId && !isIndexDocument(itemId)) {
      this.config.onDocumentReceived?.(itemId)
    }
  }

  private registerLifecycleServices(services: SyncWorkerServices): void {
    const {
      activeTabLock, docs, docStorage, syncLogDatabase, manualRecoveryStore, storageRecoveryService, indexManager,
      docStore, snapshotPusher, itemSyncState, puller, orchestrator, snapshotRewriter, syncProgress,
    } = services

    // Teardown runs in LIFO order (reverse registration order).
    // Startup runs in FIFO order (registration order).
    // Register items that should stop last first, and items that should stop first last.
    //
    // Note: Local storage clearing during account logout is handled exclusively by the
    // main thread (clearAccountLocalData in localDataCleanup.ts) after the worker has cleanly
    // closed all connections. The worker must not attempt to clear databases on shutdown.
    //
    // Each component is stopped here and only here, once. A service with `onStart` is only stopped if
    // that succeeded, so releasing a component that holds work before starting is registered apart.
    const registrations: ServiceRegistration<{ clearLocalData?: boolean }>[] = [
      // First, so nothing else starts unless this tab is the account's active tab, and released last,
      // once everything else has stopped
      {
        name: 'ActiveTabLock',
        onStart: () => activeTabLock.acquire(),
        onStop: () => activeTabLock.release(),
      },
      // Closed after everything that writes to them, because an open connection blocks a data clear.
      // Any component may quarantine an item as it stops, and so may a doc that fails to load meanwhile.
      { name: 'SyncLogDatabase', onStop: () => syncLogDatabase.close() },
      { name: 'ManualRecoveryStore', onStop: () => manualRecoveryStore.close() },
      // An item's doc is stored before the index lists or tombstones it, so an index change made for a doc
      // that got stored has to finish too. The puller's last cursor is saved by now.
      {
        name: 'SyncMetadata',
        onStop: async () => {
          await indexManager.waitForIdle()
          await this.syncMetadata.close()
        },
      },
      // Closed even if the docs couldn't be stored. It's never cleared here (see the note above): through an
      // open connection, that would block the main thread deleting the database.
      { name: 'DocStorage', onStop: () => docStorage.close() },
      // Stores what is left in memory, so before its database closes
      { name: 'LocalDocs', onStop: () => docs.shutdown() },
      // Stops after everything that changes the records, and saves what they changed
      { name: 'ItemSyncState', onStop: options => itemSyncState.shutdown(options) },
      {
        name: 'StorageRecoveryService',
        onStart: () => storageRecoveryService.start(),
        onStop: () => storageRecoveryService.stop(),
      },
      { name: 'IndexDocument', onStart: () => indexManager.ensureIndexDocument() },
      { name: 'DocStore', onStop: () => docStore.shutdown() },
      { name: 'SnapshotPusher', onStop: () => snapshotPusher.shutdown() },
      // Before anything syncs. A failure stops the start, which the main thread retries: without its
      // records, a session would push no pending edits, and wouldn't know which snapshots it has merged.
      { name: 'ItemRecords', onStart: () => this.loadItemRecords(services) },
      {
        name: 'SyncLogPuller',
        onStart: () => puller.loadState(),
        onStop: options => puller.shutdown(options),
      },
      {
        name: 'SyncOrchestrator',
        onStart: () => orchestrator.start(),
        onStop: () => orchestrator.shutdown(),
      },
      { name: 'SnapshotRewriter', onStop: () => snapshotRewriter.cancel() },
      {
        name: 'SyncProgressTracker',
        onStart: () => syncProgress.start(),
        onStop: () => syncProgress.stop(),
      },
    ]

    for (const registration of registrations) {
      this.lifecycle.register(registration)
    }
  }

  /**
   * Loads what earlier sessions left for each item: its sync record and parked log rows. Then runs the
   * startup audit, which re-queues every item left flagged. Quarantined ones too, as nothing else would
   * upload what they owe. Server snapshots an earlier session found not to decrypt may still be replaced.
   */
  private async loadItemRecords(services: SyncWorkerServices): Promise<void> {
    const { itemSyncState, itemReconciler, recoveryManager, snapshotSchedule } = services
    const [flagged] = await Promise.all([itemSyncState.load(), itemReconciler.load()])
    try {
      for (const { itemId, kind, serverVersion } of await recoveryManager.listRecoveryItems()) {
        if (kind === 'snapshotDecryption' && serverVersion !== undefined) {
          itemSyncState.allowReplacing(itemId, serverVersion)
        }
      }
    } catch (error) {
      log.error('Failed to read manual recovery entries during startup audit', error)
    }
    snapshotSchedule.queueRestored(flagged)
  }

  /** Marks items for a snapshot without debouncing, so their full state is delivered */
  private requestSnapshot(itemIds: ItemId[]): void {
    for (const itemId of itemIds) {
      this.services.snapshotSchedule.markItemDirty(itemId, 0)
    }
  }

  /**
   * Marks restored items pending, so whatever they hold that the server lacks gets pushed, and asks
   * for their snapshots
   */
  async markRestored(itemIds: ItemId[]): Promise<void> {
    this.requestSnapshot(itemIds)
    await this.services.changeOutbox.markAll(itemIds)
  }

  /** Tells the components waiting on a key that the keyring has changed */
  onKeyringUpdated(): void {
    this.services.itemReconciler.onKeyringUpdated()
  }

  async initialize(): Promise<void> {
    try {
      await this.initializeLocalData()
    } catch (error) {
      await this.syncMetadata.close()
      if (error instanceof LocalKeyUnavailableError || error instanceof LocalDataUnreadableError) {
        await this.reportLocalDataUnavailable(error)
      }
      throw error
    }
    await this.lifecycle.start()
    await this.services.accountSettings.load()
    fireAndForget(
      this.services.dataVersionTracker.onStart(this.hasLocalDataAtStart),
      'SyncWorkerContext:recordDeviceDataVersion',
    )
  }

  /** Everything before services start: the device gate, migration, and opening local storage */
  private async initializeLocalData(): Promise<void> {
    // Checked before anything else: starting would record the current level for a device whose
    // only data is in a layout the app no longer reads, stranding that data
    await this.checkDeviceDataVersion()
    // Stores only read the current layout, so the migration runs first. A failure must stop
    // initialization: starting would create an empty index, and a later migration would then keep it
    // over the old one. Local storage is opened under the same lock, before any doc is read from it.
    const local = await this.withLocalDataLock(async () => {
      await this.legacy.migrateLocalData?.(this.accountId, this.syncMetadata)
      const { upgradeLocalEncryption } = this.legacy
      const opened = await openLocalStorage({
        accountId: this.accountId,
        keys: this.config.localKeys,
        upgrade: upgradeLocalEncryption && (storage => upgradeLocalEncryption({
          ...storage,
          syncMetadata: this.syncMetadata,
          onRetiring: () => this.clientEventHub.emit({ type: 'retiringLegacyStores', accountId: this.accountId }),
        })),
        onOpenFailure: (key, error) => this.handleOpenFailure(key, error),
        onQuotaFallback: () => this.clientEventHub.emit({
          type: 'quotaExceeded',
          message: "There isn't enough storage space to encrypt this device's data. It will be retried later.",
        }),
      })
      try {
        if (this.needsSyncReset) {
          await resetSyncState(this.accountId, this.syncMetadata, () => this.listIndexedItems(opened))
        }
      } catch (error) {
        await opened.storage.close()
        throw error
      }
      return opened
    })
    // A shutdown while waiting for the lock has already stopped this context
    if (this.isStopped) {
      await local.storage.close()
      throw new AbortError('The sync worker context was shut down during initialization')
    }
    this.createComponents(local)
    // Checked before starting, which creates an empty index for a new device
    this.hasLocalDataAtStart = await this.services.indexStore.hasIndex()
  }

  private async listIndexedItems(local: LocalStorage): Promise<ItemId[]> {
    const index = await new IndexStore(this.syncMetadata, { cipher: local.cipher }).getIndex()
    return index?.itemIds ?? []
  }

  /**
   * Tells the app this device's local data can't be opened, with how many items have changes that may
   * not have been pushed (pending marks in the item sync records, which need no key), so it can offer recovery. The data
   * is never reset here.
   */
  private async reportLocalDataUnavailable(error: LocalKeyUnavailableError | LocalDataUnreadableError): Promise<void> {
    let unpushedChanges = 0
    try {
      unpushedChanges = await SyncLogDatabase.countPending(this.accountId)
    } catch (countError) {
      log.warn('Could not count unpushed changes', countError)
    }
    this.clientEventHub.emit({
      type: 'localDataUnavailable',
      ...(error instanceof LocalKeyUnavailableError && error.kver ? { kver: error.kver } : {}),
      unpushedChanges,
    })
  }

  /**
   * Refuses to start when this device's local data is below the app's minimum level, so the app can
   * send it through its migration app. A device without local data starts at the current level.
   */
  private async checkDeviceDataVersion(): Promise<void> {
    const minDataVersion = this.config.minDataVersion ?? 0
    if (minDataVersion === 0) return
    if (await readDeviceDataVersion(this.syncMetadata) >= minDataVersion) return
    // Local storage isn't open yet, but finding an index doesn't need its key
    const hasLocalData = await new IndexStore(this.syncMetadata).hasIndex()
    if (!hasLocalData && !(await this.config.hasLegacyLocalData?.(this.accountId))) return
    this.clientEventHub.emit({ type: 'migrationRequired', reason: 'device' })
    throw new MigrationRequiredError('device')
  }

  /**
   * Runs `task` while holding the account's local data Web Lock. Otherwise a tab could copy an old
   * value over one another tab's engine has already written since migrating, two tabs could each
   * create a device storage key, or a late tab could reset sync state the active tab has moved on from.
   */
  private async withLocalDataLock<T>(task: () => Promise<T>): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator?.locks?.request) {
      const lockName = `${getVaultStorageNames().accountPrefixes.localDataMigrationLock}${this.accountId}`
      return navigator.locks.request(lockName, { mode: 'exclusive' }, task)
    }
    return task()
  }

  /**
   * Another tab stole the active-tab lock: stops this session as a shutdown would, then tells the app,
   * which closes the worker without resetting what it shows
   */
  private onDisplaced(): void {
    fireAndForget((async () => {
      try {
        await this.shutdown()
      } finally {
        this.clientEventHub.emit({ type: 'displaced' })
        this.config.onDisplaced?.()
      }
    })(), 'SyncWorkerContext:onDisplaced')
  }

  async shutdown(options?: { clearLocalData?: boolean }): Promise<void> {
    this.isStopped = true
    // Every component stops starting new work before any of them is stopped
    this.session.markShutdown()
    await this.lifecycle.stop(options)
  }

  /**
   * Wraps the device storage key with the newly active data key, after a deliberate key rotation. The
   * keyring keeps every version, so the old wrap stays readable and a failure here loses nothing: it
   * is logged and left for the next rotation.
   */
  async rewrapDeviceKey(): Promise<void> {
    const storage = this.sealedStorage
    const keys = this.config.localKeys
    if (!storage || !keys) return
    try {
      await this.withLocalDataLock(async () => {
        const rewrapped = await LocalCipher.rewrap(await storage.getMeta(DSK_KEY), keys, this.accountId)
        if (rewrapped) {
          await storage.putMeta(DSK_KEY, rewrapped)
        }
      })
    } catch (error) {
      log.error('Failed to re-wrap the device storage key', error)
    }
  }

  /**
   * Records a document whose sealed chunks failed to decrypt, and quarantines it once. The data is
   * left in place: it's replaced only when the user chooses to (see `ItemRecoveryService.replaceFromServer`).
   */
  private handleOpenFailure(key: string[], error: unknown): void {
    const [documentId] = key
    // Builds before `LocalDocs` also stored an ID for the storage itself, which isn't a document
    if (key.length < 2 || this.unreadableDocuments.has(documentId)) return
    this.unreadableDocuments.add(documentId)
    const itemId = toVaultItemIdFromAutomergeId(documentId as DocumentId)
    const recoveryManager = this._services?.recoveryManager
    if (!recoveryManager) return
    fireAndForget(
      recoveryManager.reportDecryptionFailure(itemId, 'localDecryption', error),
      'SyncWorkerContext:reportDecryptionFailure',
    )
  }

  /** Records whether the device is online, and tells the components that react to it */
  setOnlineState(isOnline: boolean): void {
    if (!this.session.setOnline(isOnline) || !this._services) return
    this._services.orchestrator.onOnlineStateChange()
  }

  async retrySave(): Promise<RetrySaveResult> {
    return this.services.storageRecoveryService.retrySave()
  }

  /**
   * Loads what's new on the server when a session starts, with a poll. If that leaves the device with no
   * items, or in the migration app, it then runs a manifest sync, even if one ran within the hour. Throws
   * if a device with no items couldn't fetch the manifest, unless the session has expired, so that
   * starting up is retried; a device with items carries on with them.
   */
  async bootstrapItems(): Promise<void> {
    const { orchestrator, indexManager } = this.services
    const hasItems = async () => (await indexManager.listItemIds()).length > 0
    await orchestrator.pollNow()
    if (await hasItems() && !this.legacy.fetchManifestEverySession) return
    const result = await orchestrator.syncManifest()
    if (result || orchestrator.isAuthPaused) return
    if (!await hasItems()) {
      throw new Error('Could not load the account\'s items from the server')
    }
  }

  /**
   * Fetches every item the server has a newer copy of, quarantined ones too, in a poll that also pushes
   * and uploads what this device owes. Returns whether it all merged.
   */
  async fullResync(): Promise<boolean> {
    const result = await this.services.orchestrator.syncManifest({ force: true })
    return result?.success ?? false
  }

  /** What this session is waiting on, for a migration app to report when it stalls */
  getSyncDiagnostics(): SyncDiagnostics {
    return {
      isOnline: this.session.isOnline,
      caughtUp: this.services.puller.isCaughtUp,
    }
  }

  /**
   * Records whether this tab is visible. `returned` says the user just came back to it (it became
   * visible or got focus), so the session polls now if its last poll is stale.
   */
  setVisibility(visible: boolean, returned = false): void {
    if (!this._services) return
    this._services.foregroundTracker.setVisible(visible)
    if (returned) {
      this._services.orchestrator.onForeground()
    }
  }

  /**
   * Saves the item records now, so the startup audit finds the dirty flags if the page is
   * closed, and flushes the log push. Snapshots aren't forced up: the log already delivers the change.
   */
  onPageHidden(): void {
    const { orchestrator, itemSyncState } = this.services
    itemSyncState.flushPendingSave()
    orchestrator.flush()
  }

  /** Records that the user is using this tab */
  reportActivity(): void {
    this._services?.foregroundTracker.noteActivity()
  }

  /**
   * Counts the items whose local changes the server may not have: pending marks or a snapshot still
   * to upload, plus quarantined items. It first gives pending pushes a short chance to finish, so
   * changes about to sync aren't reported.
   */
  async getUnsyncedChanges(): Promise<UnsyncedChanges> {
    const { snapshotPusher, itemSyncState } = this.services
    try {
      await withTimeout(
        SYNC_TIMEOUTS.unsyncedChangesFlush,
        signal => untilAborted(snapshotPusher.flushPendingSnapshots(), signal),
      )
    } catch (error) {
      log.warn('Pending snapshots did not finish uploading before counting unsynced changes', error)
    }
    return this.countChanges(itemSyncState.listFlagged())
  }

  /**
   * Counts the items whose changes haven't reached the server, without pushing anything first. A
   * snapshot still to upload doesn't count: its changes are already in the log, for other devices to pull.
   * Also counts the items that have waited too long, by what holds them up.
   */
  async countUnpushedChanges(): Promise<UnpushedChanges> {
    const { pending, quarantined } = await this.readUnsyncedMarks()
    const stuckItems = countStuckItems(pending.values(), Date.now())
    return {
      pendingItems: pending.size,
      quarantinedItems: quarantined.size,
      ...(stuckItems ? { stuckItems } : {}),
    }
  }

  /** Counts the items with pending marks or in `otherItemIds` once each, and quarantined items apart */
  private async countChanges(otherItemIds: ItemId[]): Promise<UnsyncedChanges> {
    const { pending, quarantined } = await this.readUnsyncedMarks()
    const pendingItems = new Set([...pending.keys(), ...otherItemIds])
    for (const itemId of quarantined) {
      pendingItems.delete(itemId)
    }
    return { pendingItems: pendingItems.size, quarantinedItems: quarantined.size }
  }

  /** The pending marks of items that aren't quarantined, and the quarantined items */
  private async readUnsyncedMarks(): Promise<{ pending: Map<ItemId, PendingMark>, quarantined: Set<ItemId> }> {
    const { itemSyncState, recoveryManager } = this.services
    const recoveryEntries = await recoveryManager.listRecoveryItems()
    const quarantined = new Set(recoveryEntries.map(entry => entry.itemId))
    const pending = itemSyncState.listPendingMarks()
    for (const itemId of quarantined) {
      pending.delete(itemId)
    }
    return { pending, quarantined }
  }
}

/** Binds the events that components raise for ones built after them, once every component exists */
function bindSignals(signals: SyncSignals, services: SyncWorkerServices): void {
  const {
    orchestrator, accountSettings, manifestSyncManager, itemRecoveryService, changeOutbox,
  } = services

  /** Marks an item pending, resolving once the mark is stored, so its changes are pushed */
  const markPending = async (itemId: ItemId): Promise<void> => {
    try {
      await changeOutbox.mark(itemId)
    } catch (error) {
      // A full disk is reported to the user, and the change and its mark stand in memory until `retrySave`
      if (!isQuotaError(error)) throw error
      log.warn(`Failed to mark ${itemId} pending while storage is full`, error)
    }
  }

  signals.bind({
    workDue: () => orchestrator.flush(),
    snapshotDue: () => orchestrator.onSnapshotDue(),
    pollNow: () => orchestrator.pollNow(),
    activity: () => orchestrator.onActivity(),
    unsentChanges: markPending,
    localDataMissing: itemId => fireAndForget(
      itemRecoveryService.restoreMissing(itemId),
      'SyncWorkerContext:restoreMissing',
    ),
    metadataUpdated: metadata => accountSettings.handleLocalMetadata(metadata),
    logRowsLost: () => manifestSyncManager.request(),
  })
}
