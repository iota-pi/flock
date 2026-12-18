import { SnapshotBuilder } from '../SnapshotBuilder'
import { SnapshotPusher } from '../SnapshotPusher'
import { SnapshotRewriter } from '../SnapshotRewriter'
import type { InboundLayer } from './inboundLayer'
import type { LayerContext } from './layerContext'
import type { OutboundLayer } from './outboundLayer'
import type { StorageLayer } from './storageLayer'

export interface SnapshotLayerDeps extends
  Pick<StorageLayer, 'docStore' | 'indexManager' | 'itemSyncState' | 'recoveryManager' | 'snapshotSchedule'>,
  Pick<InboundLayer, 'puller'>,
  Pick<OutboundLayer, 'changeOutbox'> {}

/** What builds and uploads the snapshots that `SnapshotSchedule` says are due */
export interface SnapshotLayer {
  snapshotRewriter: SnapshotRewriter
  snapshotPusher: SnapshotPusher
}

export function buildSnapshotLayer(context: LayerContext, deps: SnapshotLayerDeps): SnapshotLayer {
  const { accountId, session, clientEventHub, apiClient, keys, domain, signals } = context
  const { docStore, indexManager, itemSyncState, recoveryManager, snapshotSchedule, puller, changeOutbox } = deps

  const snapshotRewriter = new SnapshotRewriter({
    accountId,
    schedule: snapshotSchedule,
    state: itemSyncState,
    indexManager,
    apiClient,
    session,
    catchUp: puller,
    runPollNow: () => signals.raise.pollNow(),
    onStage: stage => clientEventHub.emit({ type: 'reencryptStage', stage }),
  })

  const snapshotPusher = new SnapshotPusher({
    accountId,
    session,
    schedule: snapshotSchedule,
    state: itemSyncState,
    builder: new SnapshotBuilder(docStore, keys, domain.codec, itemSyncState),
    pushToLog: (itemIds, signal) => changeOutbox.pushItems(itemIds, signal),
    storeDocs: itemIds => docStore.flushToStorage(itemIds),
    onSnapshotStored: details => {
      itemSyncState.confirmSnapshotOnly(details.itemId, details.heads)
      snapshotRewriter.onSnapshotStored(details)
    },
    onSnapshotAbandoned: (itemId, reason) => snapshotRewriter.onSnapshotAbandoned(itemId, reason),
    eventHub: clientEventHub,
    recoveryManager,
    apiClient,
    runPollNow: () => signals.raise.pollNow(),
    isCaughtUp: () => puller.isCaughtUp,
    hasPendingMarks: () => itemSyncState.listPending().length > 0,
  })

  return { snapshotRewriter, snapshotPusher }
}
