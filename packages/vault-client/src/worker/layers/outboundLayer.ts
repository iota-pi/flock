import { ChangeOutbox } from '../ChangeOutbox'
import { createLogExchange, type LogExchange } from '../LogExchange'
import type { SyncProgressTracker } from '../SyncProgressTracker'
import type { InboundLayer } from './inboundLayer'
import type { LayerContext } from './layerContext'
import type { StorageLayer } from './storageLayer'

export interface OutboundLayerDeps extends
  Pick<StorageLayer, 'docStore' | 'itemSyncState' | 'oversizedItems' | 'recoveryManager' | 'snapshotSchedule'>,
  Pick<InboundLayer, 'puller'> {
  syncProgress: SyncProgressTracker
}

/** What pushes local changes to the log */
export interface OutboundLayer {
  /** Pushes and pulls in one request, so it needs the puller */
  logExchange: LogExchange
  changeOutbox: ChangeOutbox
}

export function buildOutboundLayer(context: LayerContext, deps: OutboundLayerDeps): OutboundLayer {
  const { accountId, session, apiClient, keys, signals } = context
  const { docStore, itemSyncState, oversizedItems, recoveryManager, snapshotSchedule, puller, syncProgress } = deps

  const logExchange = createLogExchange({ accountId, session, puller, apiClient })

  const changeOutbox = new ChangeOutbox({
    docStore,
    keys,
    session,
    itemSyncState,
    exchange: logExchange,
    oversizedItems,
    recoveryManager,
    onMarked: () => {
      signals.raise.workDue()
      syncProgress.scheduleRecount()
    },
    // The acknowledgement is the one place an edit makes its item dirty
    onAcknowledged: itemId => snapshotSchedule.markItemDirty(itemId),
  })

  return { logExchange, changeOutbox }
}
