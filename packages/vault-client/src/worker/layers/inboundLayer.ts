import type { ItemId } from '@vault/shared'
import { isServerCopyQuarantine } from '../../shared/manualRecoveryStore'
import { isAbortError } from '../../utils/abort'
import { createLogger } from '../../utils/logger'
import type { ForegroundTracker } from '../ForegroundTracker'
import { IncomingChanges } from '../IncomingChanges'
import { ItemReconciler } from '../ItemReconciler'
import { ManifestHydrator } from '../ManifestHydrator'
import { INBOUND_MESSAGE_RESOLVABLE_KINDS } from '../RecoveryManager'
import { LogCursorStore } from '../stores/LogCursorStore'
import { SyncLogPuller } from '../SyncLogPuller'
import { isIndexDocument } from '../utils/automerge'
import type { LayerContext } from './layerContext'
import { createServerHeadsAdvancer, type StorageLayer } from './storageLayer'

const log = createLogger('InboundLayer')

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
  const { accountId, session, clientEventHub, apiClient, keys, legacy, signals, onKeyVersionMissing } = context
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
    onKeyVersionMissing,
    decodeLegacyItem: legacy.decodeLegacyItem,
    onMigrationRequired: () => clientEventHub.emit({ type: 'migrationRequired', reason: 'account' }),
    onDecryptionFailure: (itemId, error, serverVersion) => (
      recoveryManager.reportDecryptionFailure(itemId, 'snapshotDecryption', error, { serverVersion })
    ),
    // Quarantined with the version that failed, so manifest sync skips it until the server has a newer one
    // The hydrator logs the error, which can quote decrypted content, so it isn't stored
    onRepeatedHydrationError: (itemId, _error, serverVersion) => (
      recoveryManager.quarantine(itemId, 'unknown', { code: 'hydrationFailed' }, { serverVersion })
    ),
    onItemSnapshotHydrated: createServerHeadsAdvancer({ docStore, itemSyncState }),
    onItemsSettled: itemIds => recoveryManager.resolveQuarantines(itemIds, isServerCopyQuarantine),
    onLocalChangesFound: itemId => signals.raise.unsentChanges(itemId),
  })

  const incoming = new IncomingChanges({
    docStore,
    indexManager,
    itemSyncState,
    onItemApplied: deps.onItemApplied,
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
    cursorStore: new LogCursorStore(accountId),
    docs: docStore,
    keys,
    session,
    incoming,
    reconciler: itemReconciler,
    askManifest: options => signals.raise.askManifest(options),
    itemSyncState,
    onKeyVersionMissing,
    onRemoteChangesApplied: itemIds => {
      // Someone is using another device, so poll at the active rate while a tab is visible
      foregroundTracker.noteActivity()
      return recoveryManager.resolveQuarantines(itemIds, INBOUND_MESSAGE_RESOLVABLE_KINDS)
    },
    // At start, so this is the one place the item records load
    onLoad: async () => {
      const [flagged] = await Promise.all([itemSyncState.load(), itemReconciler.load()])
      if (flagged.length === 0) return
      // The startup audit: re-queues what an earlier session left flagged, apart from quarantined
      // items. A quarantine that can't be read quarantines nothing, so every flagged item goes up.
      const quarantined = new Set<ItemId>()
      try {
        for (const { itemId } of await recoveryManager.listRecoveryItems()) {
          quarantined.add(itemId)
        }
      } catch (error) {
        if (isAbortError(error)) return
        log.error('Failed to read manual recovery entries during startup audit', error)
      }
      snapshotSchedule.queueRestored(flagged.filter(itemId => !quarantined.has(itemId)))
    },
  })

  return { manifestHydrator, itemReconciler, puller }
}
