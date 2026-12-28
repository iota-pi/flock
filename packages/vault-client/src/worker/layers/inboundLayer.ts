import type { ItemId } from '@vault/shared'
import { isServerCopyQuarantine } from '../../shared/manualRecoveryStore'
import type { ForegroundTracker } from '../ForegroundTracker'
import { IncomingChanges } from '../IncomingChanges'
import { ItemReconciler } from '../ItemReconciler'
import { ManifestHydrator } from '../ManifestHydrator'
import { INBOUND_MESSAGE_RESOLVABLE_KINDS } from '../RecoveryManager'
import { LogCursorStore } from '../stores/LogCursorStore'
import { SyncLogPuller } from '../SyncLogPuller'
import { isIndexDocument } from '../utils/automerge'
import type { LayerContext } from './layerContext'
import type { StorageLayer } from './storageLayer'

export interface InboundLayerDeps extends Pick<
  StorageLayer,
  | 'syncLogDatabase' | 'itemSyncState' | 'docStore' | 'indexManager' | 'recoveryManager' | 'snapshotSchedule'
  | 'itemOperations' | 'accountSettings'
> {
  foregroundTracker: ForegroundTracker
  /** Called when changes pulled for an item have been applied to its doc */
  onItemApplied: (itemId: ItemId) => void
  /** Called with whether the reconciler is healing items */
  onHealingChange: (isHealing: boolean) => void
}

/** What brings the server's snapshots and log rows into the local docs */
export interface InboundLayer {
  manifestHydrator: ManifestHydrator
  itemReconciler: ItemReconciler
  puller: SyncLogPuller
}

export function buildInboundLayer(context: LayerContext, deps: InboundLayerDeps): InboundLayer {
  const {
    accountId, syncMetadata, session, clientEventHub, apiClient, keys, legacy, signals, onKeyVersionMissing,
  } = context
  const {
    syncLogDatabase, itemSyncState, docStore, indexManager, recoveryManager, snapshotSchedule, itemOperations,
    accountSettings, foregroundTracker,
  } = deps

  const manifestHydrator = new ManifestHydrator({
    accountId,
    session,
    apiClient,
    docStore,
    indexManager,
    itemSyncState,
    snapshotSchedule,
    keys,
    storeItems: (items, options) => itemOperations.storeItems(items, options),
    applyServerDeletes: itemIds => itemOperations.applyServerDeletes(itemIds),
    onKeyVersionMissing,
    decodeLegacyItem: legacy.decodeLegacyItem,
    onMigrationRequired: () => clientEventHub.emit({ type: 'migrationRequired', reason: 'account' }),
    onDecryptionFailure: async (itemId, error, serverVersion) => {
      await recoveryManager.reportDecryptionFailure(itemId, 'snapshotDecryption', error, { serverVersion })
      // No device could read it, so an upload may replace it, once the user has been told
      if (serverVersion !== undefined) itemSyncState.allowReplacing(itemId, serverVersion)
    },
    // Quarantined with the version that failed, so manifest sync skips it until the server has a newer one
    // The hydrator logs the error, which can quote decrypted content, so it isn't stored
    onRepeatedHydrationError: (itemId, _error, serverVersion) => (
      recoveryManager.quarantine(itemId, 'unknown', { code: 'hydrationFailed' }, { serverVersion })
    ),
    onItemsSettled: itemIds => recoveryManager.resolveQuarantines(itemIds, isServerCopyQuarantine),
    onLocalChangesFound: itemId => signals.raise.unsentChanges(itemId),
  })

  const incoming = new IncomingChanges({
    docStore,
    indexManager,
    itemSyncState,
    onItemApplied: deps.onItemApplied,
    // Nothing is left to recover, whatever was wrong with the item
    onItemsDeleted: itemIds => recoveryManager.resolveQuarantines(itemIds, () => true),
    isUnindexed: itemId => accountSettings.isSettingsDoc(itemId) || isIndexDocument(itemId),
  })

  const itemReconciler = new ItemReconciler({
    db: syncLogDatabase,
    keys,
    docStore,
    indexManager,
    incoming,
    itemSyncState,
    recoveryManager,
    fetchSnapshots: (itemIds, signal) => manifestHydrator.fetchSnapshots(itemIds, signal),
    onWorkDue: () => signals.raise.workDue(),
    onKeyVersionMissing,
    onHealingChange: deps.onHealingChange,
  })

  const puller = new SyncLogPuller({
    cursorStore: new LogCursorStore(syncMetadata),
    keys,
    session,
    incoming,
    reconciler: itemReconciler,
    onRowsLost: () => signals.raise.logRowsLost(),
    itemSyncState,
    onKeyVersionMissing,
    onRemoteChangesApplied: itemIds => {
      // Someone is using another device, so poll at the active rate while a tab is visible
      foregroundTracker.noteActivity()
      return recoveryManager.resolveQuarantines(itemIds, INBOUND_MESSAGE_RESOLVABLE_KINDS)
    },
  })

  return { manifestHydrator, itemReconciler, puller }
}
