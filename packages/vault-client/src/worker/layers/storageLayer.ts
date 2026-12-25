import type { DocHandle, Repo } from '@automerge/automerge-repo/slim'

import { settingsDocId, type ItemId } from '@vault/shared'
import { AccountSettings } from '../AccountSettings'
import { AutomergeRepoManager } from '../AutomergeRepoManager'
import { AutomergeDocStore, AutomergeIndexManager } from '../docStore'
import type { RepoDoc } from '../docStore/AutomergeDocStore'
import { ItemOperations } from '../ItemOperations'
import { ItemSyncState } from '../ItemSyncState'
import type { LocalStorage } from '../localEncryption/openLocalStorage'
import { OversizedItems } from '../OversizedItems'
import { RecoveryManager } from '../RecoveryManager'
import { SnapshotSchedule } from '../SnapshotSchedule'
import { IndexStore } from '../stores/IndexStore'
import { SyncLogDatabase } from '../stores/SyncLogDatabase'
import { toDocumentIdFromItemId } from '../utils/automerge'
import type { LayerContext } from './layerContext'

export interface StorageLayerDeps {
  local: LocalStorage
  repoSaveDebounceMs?: number
  /** Whether a document's sealed local records failed to decrypt this session */
  isLocallyUnreadable: (documentId: string) => boolean
  onDocHandleReplaced?: (itemId: ItemId, handle: DocHandle<RepoDoc>) => void
  /** Called with every indexed document ID, including the settings document */
  onIndexUpdated?: (itemIds: ItemId[]) => void
}

/** The account's local data: its docs, what is recorded about them, and the operations that edit them */
export interface StorageLayer {
  indexStore: IndexStore
  syncLogDatabase: SyncLogDatabase
  itemSyncState: ItemSyncState
  repoManager: AutomergeRepoManager
  repo: Repo
  docStore: AutomergeDocStore
  indexManager: AutomergeIndexManager
  recoveryManager: RecoveryManager
  oversizedItems: OversizedItems
  /** Here rather than in the snapshot layer, because the layers before that one mark items due */
  snapshotSchedule: SnapshotSchedule
  itemOperations: ItemOperations
  accountSettings: AccountSettings
}

export function buildStorageLayer(context: LayerContext, deps: StorageLayerDeps): StorageLayer {
  const { accountId, session, clientEventHub, apiClient, domain, legacy, signals } = context
  const { local } = deps

  const indexStore = new IndexStore(accountId, local.cipher ? { cipher: local.cipher } : undefined)
  const syncLogDatabase = new SyncLogDatabase(accountId)
  const itemSyncState = new ItemSyncState({ db: syncLogDatabase, session })

  const repoManager = new AutomergeRepoManager(accountId, local.storage, {
    saveDebounceRate: deps.repoSaveDebounceMs,
  })
  const { repo } = repoManager

  const docStore = new AutomergeDocStore({
    repo,
    onHandleReplaced: deps.onDocHandleReplaced,
    storageAdapter: repoManager.storage,
    codec: domain.codec,
    onLocalDataMissing: itemId => signals.raise.localDataMissing(itemId),
  })

  const settingsId = settingsDocId(accountId)
  const indexManager = new AutomergeIndexManager({
    accountId,
    indexStore,
    onIndexUpdated: itemIds => {
      deps.onIndexUpdated?.(itemIds)
      clientEventHub.emit({ type: 'indexUpdated', itemIds: itemIds.filter(id => id !== settingsId) })
    },
    onMetadataUpdated: metadata => signals.raise.metadataUpdated(metadata),
  })

  const recoveryManager = new RecoveryManager({ accountId, eventHub: clientEventHub })
  const oversizedItems = new OversizedItems({ recoveryManager, eventHub: clientEventHub })

  const snapshotSchedule = new SnapshotSchedule({
    state: itemSyncState,
    session,
    onDueChanged: () => signals.raise.snapshotDue(),
  })

  // Only the mark: the push's acknowledgement marks the item dirty for its snapshot
  const markDocumentDirty = (itemId: ItemId) => signals.raise.unsentChanges(itemId)

  const itemOperations = new ItemOperations({
    accountId,
    docStore,
    isLocallyUnreadable: itemId => deps.isLocallyUnreadable(toDocumentIdFromItemId(itemId)),
    indexManager,
    eventHub: clientEventHub,
    markDocumentDirty,
    forgetPendingChanges: async itemId => {
      const tick = itemSyncState.getPendingTick(itemId)
      if (tick !== undefined) await itemSyncState.clearPending(itemId, tick)
    },
    replaceServerSnapshot: async itemId => {
      const entry = (await recoveryManager.listRecoveryItems()).find(({ itemId: id }) => id === itemId)
      await itemSyncState.replaceServerSnapshot(itemId, entry?.serverVersion)
      // Only now, or a poll could find the item still held, and leave it until something else is due
      snapshotSchedule.markItemDirty(itemId, 0)
    },
    isHeld: itemId => itemSyncState.isHeld(itemId),
    recoveryManager,
    hooks: domain.hooks,
    mergedTextFields: domain.mergedTextFields,
  })

  const accountSettings = new AccountSettings({
    accountId,
    docStore,
    indexManager,
    eventHub: clientEventHub,
    markDocumentDirty,
    syncedKeys: domain.syncedMetadataKeys,
    legacySettings: legacy.legacySettings,
    withAuth: request => apiClient.executeWithAuth(request),
  })

  return {
    indexStore,
    syncLogDatabase,
    itemSyncState,
    repoManager,
    repo,
    docStore,
    indexManager,
    recoveryManager,
    oversizedItems,
    snapshotSchedule,
    itemOperations,
    accountSettings,
  }
}
