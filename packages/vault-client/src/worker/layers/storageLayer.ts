import { settingsDocId, type ItemId } from '@vault/shared'
import { createManualRecoveryStore } from '../../shared/manualRecoveryStore'
import type { KeyValueStore } from '../../utils/KeyValueStore'
import { AccountSettings } from '../AccountSettings'
import { AutomergeDocStore, AutomergeIndexManager, type RepoDoc } from '../docStore'
import { ItemOperations } from '../ItemOperations'
import { ItemSyncState } from '../ItemSyncState'
import { LocalDocs } from '../LocalDocs'
import type { LocalStorage } from '../localEncryption/openLocalStorage'
import { OversizedItems } from '../OversizedItems'
import { RecoveryManager } from '../RecoveryManager'
import { SnapshotSchedule } from '../SnapshotSchedule'
import { IndexStore } from '../stores/IndexStore'
import { SyncLogDatabase } from '../stores/SyncLogDatabase'
import { toDocumentIdFromItemId, toVaultItemIdFromAutomergeId } from '../utils/automerge'
import type { VaultIndexedDBStorageAdapter } from '../VaultIndexedDBStorageAdapter'
import type { LayerContext } from './layerContext'

export interface StorageLayerDeps {
  local: LocalStorage
  /** Whether a document's sealed local records failed to decrypt this session */
  isLocallyUnreadable: (documentId: string) => boolean
  onDocChanged?: (itemId: ItemId, doc: RepoDoc) => void
  /** Called with every indexed document ID, including the settings document */
  onIndexUpdated?: (itemIds: ItemId[]) => void
}

/** The account's local data: its docs, what is recorded about them, and the operations that edit them */
export interface StorageLayer {
  indexStore: IndexStore
  syncLogDatabase: SyncLogDatabase
  itemSyncState: ItemSyncState
  /** Where the docs are kept. Only `docs` and `docStore` use it. */
  docStorage: VaultIndexedDBStorageAdapter
  docs: LocalDocs
  docStore: AutomergeDocStore
  indexManager: AutomergeIndexManager
  /** Only `recoveryManager` uses it */
  manualRecoveryStore: KeyValueStore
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

  const docStorage = local.storage
  const docs = new LocalDocs(docStorage, {
    onChange: (documentId, doc) => deps.onDocChanged?.(toVaultItemIdFromAutomergeId(documentId), doc),
  })

  const docStore = new AutomergeDocStore({
    docs,
    storageAdapter: docStorage,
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

  const manualRecoveryStore = createManualRecoveryStore(accountId)
  const recoveryManager = new RecoveryManager({ store: manualRecoveryStore, eventHub: clientEventHub })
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
    docStorage,
    docs,
    docStore,
    indexManager,
    manualRecoveryStore,
    recoveryManager,
    oversizedItems,
    snapshotSchedule,
    itemOperations,
    accountSettings,
  }
}
