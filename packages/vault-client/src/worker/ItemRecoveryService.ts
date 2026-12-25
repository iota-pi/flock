import type { DocumentId } from '@automerge/automerge-repo/slim'
import type { ItemId } from '@vault/shared'
import type { AutomergeDocStore } from './docStore'
import type { AutomergeRepoManager } from './AutomergeRepoManager'
import type { ChangeOutbox } from './ChangeOutbox'
import type { ItemOperations } from './ItemOperations'
import type { ItemReconciler } from './ItemReconciler'
import type { ItemSyncState } from './ItemSyncState'
import type { ManifestSyncManager } from './ManifestSyncManager'
import type { OversizedItems } from './OversizedItems'
import type { RecoveryManager } from './RecoveryManager'
import type { SnapshotSchedule } from './SnapshotSchedule'
import type { SyncLogPuller } from './SyncLogPuller'
import type { SyncOrchestrator } from './SyncOrchestrator'
import { toDocumentIdFromItemId } from './utils/automerge'
import { createLogger } from '../utils/logger'

const log = createLogger('ItemRecoveryService')

export interface ItemRecoveryServiceDeps {
  repoManager: AutomergeRepoManager
  docStore: AutomergeDocStore
  recoveryManager: RecoveryManager
  snapshotSchedule: Pick<SnapshotSchedule, 'markItemDirty'>
  oversizedItems: Pick<OversizedItems, 'clear'>
  outbox: Pick<ChangeOutbox, 'mark'>
  reconciler: Pick<ItemReconciler, 'reconcile'>
  orchestrator: Pick<SyncOrchestrator, 'pollNow' | 'runBetweenPolls' | 'syncManifest'>
  puller: Pick<SyncLogPuller, 'rewind' | 'hasImmediatePendingPulls'>
  itemSyncState: Pick<ItemSyncState, 'isHeld' | 'resetBaseVersion'>
  manifestSyncManager: Pick<ManifestSyncManager, 'request'>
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
   * so the app asks first. Throws, leaving the item quarantined, unless the device ends up with all the
   * server has of it (`hasServerCopy`). If it ends up with a readable copy all the same, the entry says
   * so, and the app then offers to overwrite the server's with it.
   */
  async replaceFromServer(itemId: ItemId): Promise<void> {
    const {
      repoManager, docStore, recoveryManager, orchestrator, puller, itemSyncState, manifestSyncManager, reconciler,
    } = this.deps
    const documentId = toDocumentIdFromItemId(itemId)
    // Between polls, so none can move the cursor past the item's rows again before the copy is gone
    await orchestrator.runBetweenPolls(async () => {
      // A copy that has loaded is readable, such as one an earlier try restored before it failed. It's
      // only fetched again: the Repo skips storing a deleted doc that comes back with the same heads.
      // This waits for one that's still loading, since it may hold changes that were never pushed.
      const loaded = await docStore.readItemSnapshot(itemId)
      const isReadable = loaded !== null && Object.keys(loaded).length > 0
      // Both saved first. A crash then can't leave the copy gone and the cursor past the rows that restore
      // it, nor let what those rows restore replace a server snapshot that holds more.
      if (!isReadable) await puller.rewind()
      // Even for a copy that stays, so that the item is held until a snapshot has merged since
      await itemSyncState.resetBaseVersion(itemId)
      if (!isReadable) {
        this.rewoundFor.add(itemId)
        // Drops the handle that never finished loading. Its chunks are removed here rather than left to
        // the Repo, which doesn't wait for that.
        repoManager.repo.delete(documentId)
        await repoManager.storage.removeRange([documentId])
        this.deps.onLocalCopyDiscarded(documentId)
      }
      // Fetched on its own too, as manifest sync may skip a quarantined item. The hydrator merges into
      // whatever has arrived by then rather than replace it (rule 2).
      reconciler.reconcile(itemId, { fetch: true })
      // Its manifest shows whether the server has a snapshot to wait for at all
      manifestSyncManager.request('now')
    })

    if (!await this.pollToEndOfLog() || !await this.hasServerCopy(itemId)) {
      if (this.hasUsableCopy(itemId)) {
        // A copy that fails to decrypt later is reported as `decryptionFailed` again, which replaces this
        await recoveryManager.quarantine(itemId, 'localDecryption', { code: 'serverCopyUnavailable' })
      }
      throw new Error(`The server's copy of ${itemId} could not be downloaded. Try again once sync has finished.`)
    }
    await recoveryManager.unquarantine(itemId)
  }

  /** Whether the item's local copy has loaded and is one `forceOverwriteRecoveryItem` accepts */
  private hasUsableCopy(itemId: ItemId): boolean {
    const { docStore } = this.deps
    const loaded = docStore.readLoadedDoc(itemId)
    if (!loaded || Object.keys(loaded).length === 0) return false
    const item = docStore.decodeSnapshot(itemId, loaded)
    return item !== null && !docStore.codec.isCorrupt(item)
  }

  /** Polls until there are no more pages of the log to read, returning false as soon as a poll fails or can't run */
  private async pollToEndOfLog(): Promise<boolean> {
    do {
      if (!await this.deps.orchestrator.pollNow()) return false
    } while (this.deps.puller.hasImmediatePendingPulls())
    return true
  }

  /**
   * Whether this device stores the item with all the server has of it, once its base version was reset,
   * a manifest fetched and the log read. Being in storage isn't enough: the log may have restored
   * the item, or an earlier try left it there, while its snapshot failed to download. So a snapshot
   * must have merged since, or the server have none, and then the log's rows are all it has.
   */
  private async hasServerCopy(itemId: ItemId): Promise<boolean> {
    const { docStore, itemSyncState } = this.deps
    return !itemSyncState.isHeld(itemId) && await docStore.hasDataInStorage(itemId)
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
        await this.deps.orchestrator.runBetweenPolls(async () => {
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
   * due now and the reconciler asks for the poll that runs both. A held item stays held: a retry never lets
   * its upload replace one that won't merge.
   */
  async retryRecoveryItem(itemId: ItemId): Promise<void> {
    const { recoveryManager, snapshotSchedule, oversizedItems, outbox, reconciler } = this.deps
    await recoveryManager.unquarantine(itemId)
    // A new mark, so that a push the server refused is sent again
    await outbox.mark(itemId)
    oversizedItems.clear(itemId)
    snapshotSchedule.markItemDirty(itemId, 0)
    reconciler.reconcile(itemId, { fetch: true })
  }

  /**
   * Copies an oversized item to a new ID and deletes the old one. Returns the new item's ID. It needs a
   * manifest first, to know whether the server's snapshot holds anything the copy would lack (`isHeld`):
   * deleting the old item is never refused as an upload would be.
   */
  async recreateOversizedItem(itemId: ItemId): Promise<ItemId> {
    const { itemOperations, orchestrator, oversizedItems, snapshotSchedule } = this.deps
    if (!(await orchestrator.syncManifest('now')).fetchedManifest) {
      throw new Error('This item can only be recreated while sync is working. Try again once sync has finished.')
    }
    const newItemId = await itemOperations.recreateOversizedItem(itemId)
    // The deleted old item is too large to upload, so it is pushed as a metadata-only tombstone, due now
    oversizedItems.clear(itemId)
    snapshotSchedule.markItemDirty(itemId, 0)
    return newItemId
  }
}
