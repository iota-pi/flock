import type { DocumentId } from '@automerge/automerge-repo/slim'
import type { ItemId } from '@vault/shared'
import type { AutomergeDocStore } from './docStore'
import type { AutomergeRepoManager } from './AutomergeRepoManager'
import type { ItemOperations } from './ItemOperations'
import type { ItemReconciler } from './ItemReconciler'
import type { ItemSyncState } from './ItemSyncState'
import type { RecoveryManager } from './RecoveryManager'
import type { SnapshotPusher } from './SnapshotPusher'
import type { SnapshotSchedule } from './SnapshotSchedule'
import type { SyncLogPuller } from './SyncLogPuller'
import { toDocumentIdFromItemId } from './utils/automerge'
import { createLogger } from '../utils/logger'

const log = createLogger('ItemRecoveryService')

export interface ItemRecoveryServiceDeps {
  repoManager: AutomergeRepoManager
  docStore: AutomergeDocStore
  recoveryManager: RecoveryManager
  snapshotSchedule: Pick<SnapshotSchedule, 'markItemDirty'>
  snapshotPusher: Pick<SnapshotPusher, 'clearOversized'>
  reconciler: Pick<ItemReconciler, 'reconcile'>
  /**
   * Runs a poll that fetches the item's snapshot, and returns whether the server's copy merged. False
   * when the poll failed or didn't run.
   */
  reconcileItem: (itemId: ItemId) => Promise<boolean>
  /** Runs a task while no poll runs (`SyncOrchestrator.runBetweenPolls`) */
  runBetweenPolls: (task: () => Promise<void>) => Promise<void>
  puller: Pick<SyncLogPuller, 'rewind'>
  itemSyncState: Pick<ItemSyncState, 'isAwaitingSnapshot' | 'resetBaseVersion'>
  itemOperations: ItemOperations
  /** Called once an unreadable document's local copy has been removed, so it's no longer reported unreadable */
  onLocalCopyDiscarded: (documentId: DocumentId) => void
}

/** Restores items whose local copy is gone, and runs the actions the app offers for items in recovery */
export class ItemRecoveryService {
  /** Items the log has been rewound for this session */
  private readonly rewoundFor = new Set<ItemId>()

  constructor(private readonly deps: ItemRecoveryServiceDeps) {}

  /**
   * Replaces an item whose local copy can't be decrypted with the server's copy: its snapshot, and the
   * log's rows, which may hold changes no snapshot has yet. Changes this device hadn't pushed are lost,
   * so the app asks first. The item stays quarantined if the server has no copy to replace it with.
   */
  async replaceFromServer(itemId: ItemId): Promise<void> {
    const { repoManager, docStore, recoveryManager, puller, itemSyncState } = this.deps
    const documentId = toDocumentIdFromItemId(itemId)
    // Between polls, so none can move the cursor past the item's rows again before the copy is gone
    await this.deps.runBetweenPolls(async () => {
      // A copy that has loaded is readable, such as one an earlier try restored before it failed. It's
      // only fetched again: the Repo skips storing a deleted doc that comes back with the same heads.
      const loaded = docStore.readLoadedDoc(itemId)
      if (loaded && Object.keys(loaded).length > 0) return
      // Both saved first. A crash then can't leave the copy gone and the cursor past the rows that restore
      // it, nor let what those rows restore replace a server snapshot that holds more.
      await puller.rewind()
      await itemSyncState.resetBaseVersion(itemId)
      this.rewoundFor.add(itemId)
      // Drops the handle that never finished loading. Its chunks are removed here rather than left to
      // the Repo, which doesn't wait for that.
      repoManager.repo.delete(documentId)
      await repoManager.storage.removeRange([documentId])
      this.deps.onLocalCopyDiscarded(documentId)
    })

    // Fetched on its own, so other items failing to sync can't fail it. There's no longer a local copy
    // to keep, and the hydrator merges into whatever arrived meanwhile rather than replace it (rule 2).
    const settled = await this.deps.reconcileItem(itemId)
    if (!settled || itemSyncState.isAwaitingSnapshot(itemId) || !(await docStore.hasDataInStorage(itemId))) {
      throw new Error(`The server's copy of ${itemId} could not be downloaded. Try again once sync has finished.`)
    }
    await recoveryManager.unquarantine(itemId)
  }

  /**
   * Restores an indexed item found to have no local data, from its snapshot and the log. It rewinds the
   * log once per item a session: fetching the item reports it missing again, as does every read of an
   * item the server has no copy of.
   */
  async restoreMissing(itemId: ItemId): Promise<void> {
    if (!this.rewoundFor.has(itemId)) {
      this.rewoundFor.add(itemId)
      try {
        // Before the fetch, since once the item has a doc again nothing would show that it lacks rows
        await this.deps.runBetweenPolls(async () => {
          await this.deps.puller.rewind()
          await this.deps.itemSyncState.resetBaseVersion(itemId)
        })
      } catch (error) {
        this.rewoundFor.delete(itemId)
        log.warn(`Couldn't rewind the log to restore ${itemId}; it will be tried when it's next read`, error)
        return
      }
    }
    this.deps.reconciler.reconcile(itemId, { fetch: true })
  }

  /**
   * Releases a quarantined item, pushes its snapshot again and fetches the server's. The fetch is a
   * merge, so it's harmless where the server's copy was never the problem; where it was (a snapshot
   * that didn't decrypt or hydrate), a fetch that fails again quarantines the item again. The push is
   * due now and the reconciler asks for the poll that runs both. An item awaiting the server's snapshot
   * still waits: a retry never lets its upload replace one that won't merge.
   */
  async retryRecoveryItem(itemId: ItemId): Promise<void> {
    const { recoveryManager, snapshotSchedule, snapshotPusher, reconciler } = this.deps
    await recoveryManager.unquarantine(itemId)
    snapshotPusher.clearOversized(itemId)
    snapshotSchedule.markItemDirty(itemId, 0)
    reconciler.reconcile(itemId, { fetch: true })
  }

  /** Copies an oversized item to a new ID and deletes the old one. Returns the new item's ID. */
  async recreateOversizedItem(itemId: ItemId): Promise<ItemId> {
    const { itemOperations, snapshotPusher, snapshotSchedule } = this.deps
    const newItemId = await itemOperations.recreateOversizedItem(itemId)
    // The deleted old item is too large to upload, so it is pushed as a metadata-only tombstone, due now
    snapshotPusher.clearOversized(itemId)
    snapshotSchedule.markItemDirty(itemId, 0)
    return newItemId
  }
}
