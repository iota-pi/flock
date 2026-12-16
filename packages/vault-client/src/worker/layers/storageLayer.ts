import type { DocHandle, Repo } from '@automerge/automerge-repo/slim'

import { settingsDocId, type ItemId } from '@vault/shared'
import { AccountSettings } from '../AccountSettings'
import { AutomergeRepoManager } from '../AutomergeRepoManager'
import { AutomergeDocStore, AutomergeIndexManager } from '../docStore'
import type { RepoDoc } from '../docStore/AutomergeDocStore'
import { ItemOperations } from '../ItemOperations'
import { ItemSyncState } from '../ItemSyncState'
import type { LocalStorage } from '../localEncryption/openLocalStorage'
import { RecoveryManager } from '../RecoveryManager'
import { SnapshotSchedule } from '../SnapshotSchedule'
import { IndexStore } from '../stores/IndexStore'
import { SyncLogDatabase } from '../stores/SyncLogDatabase'
import type { LayerContext } from './layerContext'

export interface StorageLayerDeps {
  local: LocalStorage
  repoSaveDebounceMs?: number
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
    isLocallyUnreadable: deps.isLocallyUnreadable,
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
    indexManager,
    eventHub: clientEventHub,
    markDocumentDirty,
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
    snapshotSchedule,
    itemOperations,
    accountSettings,
  }
}

/**
 * Returns a callback that records a merged or covered snapshot's heads as on the server. This device's
 * server heads may already be past them, such as after it pushed rows a stale snapshot lacks.
 */
export function createServerHeadsAdvancer(
  { docStore, itemSyncState }: Pick<StorageLayer, 'docStore' | 'itemSyncState'>,
) {
  return (itemId: ItemId, heads: string[]) => (
    itemSyncState.advanceServerHeads(itemId, heads, docStore.readLoadedDoc(itemId))
  )
}
