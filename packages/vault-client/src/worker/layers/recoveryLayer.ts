import { ItemRecoveryService, type ItemRecoveryServiceDeps } from '../ItemRecoveryService'
import { StorageRecoveryService } from '../StorageRecoveryService'
import type { InboundLayer } from './inboundLayer'
import type { LayerContext } from './layerContext'
import type { OutboundLayer } from './outboundLayer'
import type { PollingLayer } from './pollingLayer'
import type { SnapshotLayer } from './snapshotLayer'
import type { StorageLayer } from './storageLayer'

export interface RecoveryLayerDeps extends
  Pick<
    StorageLayer,
    | 'indexStore' | 'itemSyncState' | 'repoManager' | 'docStore' | 'recoveryManager' | 'snapshotSchedule'
    | 'oversizedItems' | 'itemOperations'
  >,
  Pick<InboundLayer, 'itemReconciler' | 'puller'>,
  Pick<OutboundLayer, 'changeOutbox'>,
  Pick<SnapshotLayer, 'snapshotPusher'>,
  Pick<PollingLayer, 'orchestrator' | 'manifestSyncManager'> {
  onLocalCopyDiscarded: ItemRecoveryServiceDeps['onLocalCopyDiscarded']
}

/** What recovers from full storage, and the user's actions on quarantined items */
export interface RecoveryLayer {
  storageRecoveryService: StorageRecoveryService
  itemRecoveryService: ItemRecoveryService
}

export function buildRecoveryLayer(context: LayerContext, deps: RecoveryLayerDeps): RecoveryLayer {
  const { session, clientEventHub } = context
  const {
    indexStore, itemSyncState, repoManager, docStore, recoveryManager, oversizedItems, snapshotSchedule, itemOperations,
    itemReconciler, puller, changeOutbox, snapshotPusher, orchestrator, manifestSyncManager,
  } = deps

  const storageRecoveryService = new StorageRecoveryService({
    session,
    clientEventHub,
    outbox: changeOutbox,
    docStore,
    itemSyncState,
    snapshotPusher,
    metadataStore: indexStore,
  })

  const itemRecoveryService = new ItemRecoveryService({
    repoManager,
    docStore,
    recoveryManager,
    snapshotSchedule,
    oversizedItems,
    outbox: changeOutbox,
    reconciler: itemReconciler,
    orchestrator,
    puller,
    itemSyncState,
    manifestSyncManager,
    itemOperations,
    onLocalCopyDiscarded: deps.onLocalCopyDiscarded,
  })

  return { storageRecoveryService, itemRecoveryService }
}
