import { SnapshotBuilder } from '../SnapshotBuilder'
import { SnapshotConflicts } from '../SnapshotConflicts'
import { SnapshotPusher } from '../SnapshotPusher'
import { SnapshotRewriter } from '../SnapshotRewriter'
import type { InboundLayer } from './inboundLayer'
import type { LayerContext } from './layerContext'
import type { OutboundLayer } from './outboundLayer'
import type { StorageLayer } from './storageLayer'

export interface SnapshotLayerDeps extends
  Pick<
    StorageLayer,
    'docStore' | 'indexManager' | 'itemSyncState' | 'recoveryManager' | 'oversizedItems' | 'snapshotSchedule'
  >,
  Pick<InboundLayer, 'puller' | 'itemReconciler'>,
  Pick<OutboundLayer, 'changeOutbox'> {}

/** What builds the dirty items' snapshots, and uploads them when `SnapshotSchedule` holds a request */
export interface SnapshotLayer {
  snapshotRewriter: SnapshotRewriter
  snapshotPusher: SnapshotPusher
}

export function buildSnapshotLayer(context: LayerContext, deps: SnapshotLayerDeps): SnapshotLayer {
  const { accountId, session, clientEventHub, apiClient, keys, domain, signals } = context
  const {
    docStore, indexManager, itemSyncState, recoveryManager, oversizedItems, snapshotSchedule, puller, itemReconciler,
    changeOutbox,
  } = deps

  const snapshotRewriter = new SnapshotRewriter({
    accountId,
    schedule: snapshotSchedule,
    state: itemSyncState,
    indexManager,
    apiClient,
    session,
    catchUp: puller,
    runPollNow: () => signals.raise.pollNow(),
  })

  const snapshotPusher = new SnapshotPusher({
    accountId,
    session,
    schedule: snapshotSchedule,
    state: itemSyncState,
    builder: new SnapshotBuilder(docStore, keys, domain.codec, itemSyncState),
    pushToLog: (itemIds, signal) => changeOutbox.pushItems(itemIds, signal),
    isRefused: itemId => changeOutbox.isRefused(itemId),
    storeDocs: itemIds => docStore.flushToStorage(itemIds),
    conflicts: new SnapshotConflicts({ keys, docStore, itemSyncState, reconciler: itemReconciler }),
    onSnapshotStored: details => snapshotRewriter.onSnapshotStored(details),
    eventHub: clientEventHub,
    recoveryManager,
    oversizedItems,
    apiClient,
    runPollNow: () => signals.raise.pollNow(),
    hasPendingMarks: () => itemSyncState.listPending().length > 0,
  })

  return { snapshotRewriter, snapshotPusher }
}
