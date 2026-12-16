import { fireAndForget } from '../../utils/fireAndForget'
import { DataVersionTracker } from '../DataVersionTracker'
import type { ForegroundTracker } from '../ForegroundTracker'
import { ManifestSyncManager } from '../ManifestSyncManager'
import { SnapshotFormatUpgrade } from '../SnapshotFormatUpgrade'
import { SyncOrchestrator, type SyncOrchestratorDeps } from '../SyncOrchestrator'
import { SyncPoller } from '../SyncPoller'
import type { InboundLayer } from './inboundLayer'
import type { LayerContext } from './layerContext'
import type { OutboundLayer } from './outboundLayer'
import type { SnapshotLayer } from './snapshotLayer'
import { createServerHeadsAdvancer, type StorageLayer } from './storageLayer'

export interface PollingLayerDeps extends
  Pick<
    StorageLayer,
    | 'docStore' | 'indexManager' | 'itemSyncState' | 'recoveryManager' | 'snapshotSchedule' | 'itemOperations'
    | 'accountSettings'
  >,
  InboundLayer,
  OutboundLayer,
  SnapshotLayer {
  foregroundTracker: ForegroundTracker
  onPollResult: SyncOrchestratorDeps['onPollResult']
  /** Caps the data version recorded for this device */
  maxDeviceVersion?: () => Promise<number>
}

/** What runs the other layers as the phases of a poll, and decides when to poll */
export interface PollingLayer {
  dataVersionTracker: DataVersionTracker
  snapshotFormatUpgrade: SnapshotFormatUpgrade | null
  manifestSyncManager: ManifestSyncManager
  poller: SyncPoller
  orchestrator: SyncOrchestrator
}

export function buildPollingLayer(context: LayerContext, deps: PollingLayerDeps): PollingLayer {
  const { accountId, session, clientEventHub, apiClient, keys, domain, legacy } = context
  const {
    docStore, indexManager, itemSyncState, recoveryManager, snapshotSchedule, itemOperations, accountSettings,
    manifestHydrator, itemReconciler, puller, logExchange, changeOutbox, snapshotRewriter, snapshotPusher,
    foregroundTracker,
  } = deps

  const dataVersionTracker = new DataVersionTracker({
    accountId,
    dataVersion: domain.dataVersion ?? 0,
    raiseAccountDataVersion: () => apiClient.raiseDataVersion({ account: accountId }),
    maxDeviceVersion: deps.maxDeviceVersion,
  })

  const snapshotFormatUpgrade = legacy.upgradeSnapshotFormat
    ? new SnapshotFormatUpgrade({
      accountId,
      onUpgraded: () => fireAndForget(
        dataVersionTracker.onSnapshotsUpgraded(),
        'SyncWorkerContext:raiseAccountDataVersion',
      ),
      rewriteSnapshots: signal => snapshotRewriter.request({ signal }),
    })
    : null

  const manifestSyncManager = new ManifestSyncManager({
    accountId,
    session,
    docStore,
    indexManager,
    snapshotSchedule,
    snapshotPusher,
    keys,
    recoveryManager,
    apiClient,
    hydrator: manifestHydrator,
    storeItems: (items, options) => itemOperations.storeItems(items, options),
    // Without a legacy source there is nothing to move: the main app's device gate keeps out the
    // local layouts that held synced keys (a device with keys left is never recorded as migrated,
    // see `SyncWorkerContext.maxDeviceVersion`), and `AccountSettings.mutate` never writes them locally
    migrateLegacySettings: legacy.legacySettings ? () => accountSettings.migrateLegacySettings() : undefined,
    fetchManifestEverySync: legacy.fetchManifestEverySync,
    uploadHeadlessSnapshots: legacy.uploadHeadlessSnapshots,
    reapplyLostDeletes: legacy.reapplyLostDeletes,
    onSyncedWithoutFailures: () => {
      snapshotFormatUpgrade?.onSyncedWithoutFailures()
      fireAndForget(dataVersionTracker.onSyncedWithoutFailures(), 'SyncWorkerContext:recordDeviceDataVersion')
    },
    onSnapshotCovered: createServerHeadsAdvancer({ docStore, itemSyncState }),
    onManifestSynced: () => itemReconciler.onManifestSynced(),
    itemSyncState,
  })

  const poller = new SyncPoller({
    session,
    puller,
    exchange: logExchange,
    outbox: changeOutbox,
    reconciler: itemReconciler,
    runManifestPhase: (stage, signal) => manifestSyncManager.runPhase(stage, signal),
    snapshots: snapshotPusher,
    rewrites: snapshotRewriter,
  })

  const orchestrator = new SyncOrchestrator({
    session,
    poller,
    clientEventHub,
    puller,
    manifestSyncManager,
    onPollResult: deps.onPollResult,
    getCadence: () => {
      if (!foregroundTracker.isVisible) return 'hidden'
      return foregroundTracker.isActive ? 'active' : 'idle'
    },
    getSnapshotDueAt: () => snapshotSchedule.nextDueAt,
  })

  return { dataVersionTracker, snapshotFormatUpgrade, manifestSyncManager, poller, orchestrator }
}
