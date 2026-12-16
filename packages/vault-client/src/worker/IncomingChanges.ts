import type { ItemId } from '@vault/shared'
import type { AutomergeDocStore, AutomergeIndexManager } from './docStore'
import type { ItemSyncState } from './ItemSyncState'
import { areHeadsEqual } from './utils/automerge'
import { AsyncMutex } from '../utils/AsyncMutex'

export interface IncomingChangesDeps {
  docStore: Pick<AutomergeDocStore, 'applyIncomingChanges' | 'flushToStorage' | 'getAutomergeItem'>
  indexManager: Pick<AutomergeIndexManager, 'addItemIds' | 'removeItemIds'>
  itemSyncState: Pick<ItemSyncState, 'getServerHeads' | 'setServerHeads' | 'isPending' | 'recordPulledChange'>
  /** Called for each item log changes were applied to, so the app sees a new document */
  onItemApplied: (itemId: ItemId) => void
  /** Whether an item is kept out of the index here, such as the account settings doc, which isn't an item */
  isUnindexed?: (itemId: ItemId) => boolean
}

/** Applies decrypted log rows to docs, for the puller and for the `ItemReconciler`'s retries */
export class IncomingChanges {
  /** Items changes were applied to, until `indexApplied` stores them and lists or tombstones them */
  private readonly unstored = new Set<ItemId>()
  /**
   * Indexing runs one call at a time. Otherwise an earlier call that read an item live could list it
   * after a later one tombstoned it, and listing takes an item out of the tombstones (rule 2).
   */
  private readonly indexMutex = new AsyncMutex()

  constructor(private readonly deps: IncomingChangesDeps) {}

  /**
   * Applies a row. Returns false when its dependencies are missing, and nothing was stored for an
   * unloaded doc. Applying never marks an item pending.
   *
   * Server heads follow the doc only if the item isn't pending and the doc matched them before these
   * changes. Otherwise it held changes of its own, which no mark may say yet (an edit marks its item
   * after changing the doc, and a frozen session's mark isn't known here), so they'd never be pushed.
   */
  async apply(itemId: ItemId, bytes: Uint8Array): Promise<boolean> {
    const isPending = this.deps.itemSyncState.isPending(itemId)
    const result = await this.deps.docStore.applyIncomingChanges(itemId, bytes, ({ headsBefore, headsAfter }) => {
      if (isPending || !headsBefore || !areHeadsEqual(headsBefore, this.deps.itemSyncState.getServerHeads(itemId))) return
      this.deps.itemSyncState.setServerHeads(itemId, headsAfter)
    })
    if (result.status === 'missingDeps') return false
    if (result.addedChanges) {
      // Recorded at once, so no save can store the cursor past the row without it (S2)
      this.deps.itemSyncState.recordPulledChange(itemId)
    }

    this.unstored.add(itemId)
    this.deps.onItemApplied(itemId)
    return true
  }

  /**
   * Stores the docs changes were applied to, then lists their items in the index, or moves the deleted
   * ones to its tombstones (rule 2), as the manifest hydrator does: an indexed item whose doc a crash
   * lost would never be fetched again (rule 1). Throws if storage fails, keeping the items for the next
   * call. The puller calls this before it moves past a page, and the `ItemReconciler` after each run, so
   * the index doesn't depend on the app subscribing to the items.
   *
   * `echoed` are the items of this device's own rows in the page, whose docs are only stored.
   */
  async indexApplied(echoed: Iterable<ItemId> = []): Promise<void> {
    await this.indexMutex.runExclusive(() => this.indexAppliedExclusive(echoed))
  }

  private async indexAppliedExclusive(echoed: Iterable<ItemId>): Promise<void> {
    // Taken now, so an item changed again meanwhile is stored and indexed by the next call
    const applied = Array.from(this.unstored)
    const touched = Array.from(new Set([...applied, ...echoed]))
    if (touched.length === 0) return
    this.unstored.clear()
    try {
      await this.deps.docStore.flushToStorage(touched)
      const live: ItemId[] = []
      const deleted: ItemId[] = []
      for (const itemId of applied) {
        if (this.deps.isUnindexed?.(itemId)) continue
        const item = await this.deps.docStore.getAutomergeItem(itemId)
        if (item?.deleted) {
          deleted.push(itemId)
        } else if (item) {
          live.push(itemId)
        }
      }
      if (live.length > 0) {
        await this.deps.indexManager.addItemIds(live)
      }
      if (deleted.length > 0) {
        await this.deps.indexManager.removeItemIds(deleted)
      }
    } catch (error) {
      for (const itemId of applied) {
        this.unstored.add(itemId)
      }
      throw error
    }
  }
}
