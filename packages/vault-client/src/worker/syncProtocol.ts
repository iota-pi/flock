import type { DataVersionStatus, ReencryptResult, ReencryptScope, SyncDiagnostics, UnsyncedChanges, VaultDoc, VaultMetadata } from '../shared/types'
import type { ManualRecoveryEntry } from '../shared/manualRecoveryStore'
import type { ItemId } from '@vault/shared'

export interface InitRepoOptions {
  /** The main thread's session token, which the worker keeps only in memory */
  authToken?: string | null
}

/** Whether saving the items that failed to save locally (e.g. over quota) succeeded this time */
export interface RetrySaveResult {
  success: boolean
  error?: string
}

/**
 * The sync worker's Comlink API. `TDoc` and `TMeta` are the app's document and metadata types,
 * as produced by its DocCodec.
 */
export interface SyncApi<TDoc extends VaultDoc = VaultDoc, TMeta extends VaultMetadata = VaultMetadata> {
  initRepo: (
    accountId: string,
    vaultKey: string,
    options?: InitRepoOptions,
  ) => Promise<void>
  setOnlineState: (isOnline: boolean) => Promise<void>
  bootstrapItems: () => Promise<void>
  // A change that can't be stored is reported with a `mutationFailed` event. The call still resolves,
  // because the worker also sends the true state, which a caller's rollback could overwrite.
  mutateItem: (id: ItemId, changes: Partial<TDoc>) => Promise<void>
  createItem: (item: TDoc) => Promise<void>
  /** Resolves with whether every item was stored */
  storeItems: (items: TDoc[]) => Promise<boolean>
  /** Resolves with whether the changes were stored */
  mutateMetadata: (changes: Partial<TMeta>) => Promise<boolean>
  exportAllBinaries: () => Promise<{ documents: Partial<Record<string, string>>; skipped: string[] }>
  restoreFromBinaries: (documents: Partial<Record<string, string>>) => Promise<string[]>
  flushSync: () => Promise<void>
  fullResync: () => Promise<boolean>
  pushSnapshots: () => Promise<void>
  /**
   * Called when the page is hidden and may be closed: saves the dirty flags now and flushes the log
   * push. Snapshots go up only if they're already due.
   */
  onPageHidden: () => Promise<void>
  /** Tries to push pending changes (briefly), then counts what still hasn't reached the server */
  getUnsyncedChanges: () => Promise<UnsyncedChanges>
  retrySave: () => Promise<RetrySaveResult>
  retryRecoveryItem: (itemId: ItemId) => Promise<void>
  /** Replaces an item whose local copy can't be decrypted with the server's copy */
  replaceFromServer: (itemId: ItemId) => Promise<void>
  forceOverwriteRecoveryItem: (itemId: ItemId) => Promise<void>
  forceDeleteRecoveryItem: (itemId: ItemId) => Promise<void>
  recreateOversizedItem: (itemId: ItemId) => Promise<ItemId>
  dismissRecoveryItem: (itemId: ItemId) => Promise<void>
  listRecoveryItems: () => Promise<ManualRecoveryEntry[]>
  updateVaultKey: (vaultKey: string) => Promise<void>
  updateAuthToken: (token: string | null) => Promise<void>
  failAuthTokenRefresh: () => Promise<void>
  reencryptAllItems: (options: ReencryptScope) => Promise<ReencryptResult>
  /** Catches the device up as a re-encryption does first, without rewriting anything (see SnapshotRewriter.prepare) */
  prepareReencryption: () => Promise<void>
  /** Stops the re-encryption in flight and clears what it has queued */
  cancelReencryption: () => Promise<void>
  /** What the session is waiting on, for a migration app to report when it stalls */
  getSyncDiagnostics: () => Promise<SyncDiagnostics>
  /**
   * Records whether the page is visible, so polling slows while none of the account's tabs is.
   * `returned` says the user just came back to it (it became visible or got focus), so the engine
   * polls now if its last poll is stale or polling is backing off.
   */
  setVisibility: (visible: boolean, returned?: boolean) => Promise<void>
  /** Records that the user is using the page, so the engine polls at the active rate for a while */
  reportActivity: () => Promise<void>
  /**
   * Reports this device's data level and asks the server to raise the account's, which it does only
   * once the account's data has none of the app's blockers. For an app's migration app.
   */
  checkDataVersion: () => Promise<DataVersionStatus>
  /** Answers at once, whatever the session is doing, so the main thread can tell a hung worker */
  ping: () => Promise<void>
  shutdown: (options?: { clearLocalData?: boolean }) => Promise<void>
}
