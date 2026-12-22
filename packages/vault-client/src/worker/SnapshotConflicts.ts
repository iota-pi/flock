import { mapWithConcurrency, type ItemId } from '@vault/shared'
import type { KeyProvider } from '../keys/Keyring'
import type { AutomergeDocStore } from './docStore'
import { findCoveredHeads } from './findSnapshotsCoveredLocally'
import type { ItemReconciler } from './ItemReconciler'
import type { ItemSyncState } from './ItemSyncState'
import type { PutSnapshotsResponse } from './SyncApiClient'
import { SYNC_BATCH_SIZES } from '../shared/syncConfig'
import { checkAlive, isAbortError } from '../utils/abort'
import { createLogger } from '../utils/logger'

const log = createLogger('SnapshotConflicts')

/** A snapshot the server refused, with the version and encrypted heads of the newer one it has */
export type SnapshotConflict = NonNullable<PutSnapshotsResponse['conflicts']>[number]

interface CoveredConflict {
  itemId: ItemId
  version: number
  heads: string[]
}

export interface SnapshotConflictsDeps {
  keys: KeyProvider
  docStore: Pick<AutomergeDocStore, 'findHandle' | 'flushToStorage' | 'readLoadedDoc'>
  itemSyncState: Pick<ItemSyncState, 'recordMerged' | 'noteServerVersion'>
  reconciler: Pick<ItemReconciler, 'fetchAtNextPoll'>
}

/**
 * Settles the uploads the server refused because it has a newer snapshot than the one this device has
 * merged (see "Version-checked uploads" in docs/sync-design.md). The base version doesn't move when the
 * log delivers a change, so the doc often has the newer snapshot's changes already, which its heads show.
 * Otherwise the item is held until `ItemReconciler` has fetched and merged that snapshot.
 */
export class SnapshotConflicts {
  /**
   * This session's live uploads. `refused` counts those the server refused, each either `settledByHeads`
   * or waiting for a fetch (`neededFetch`), apart from any that replace what the user gave up on.
   */
  private readonly counts = { sent: 0, refused: 0, settledByHeads: 0, neededFetch: 0 }

  constructor(private readonly deps: SnapshotConflictsDeps) {}

  /**
   * Settles the conflicts in the response to a request that sent `sent` live snapshots. Returns the items
   * that may go up again now. Throws only if aborted, and the server then refuses the rest again.
   */
  async settle(conflicts: SnapshotConflict[], sent: number, signal: AbortSignal): Promise<ItemId[]> {
    if (sent === 0) return []
    const covered = conflicts.length > 0 ? await this.recordCovered(conflicts, signal) : new Set<ItemId>()
    const replaced: ItemId[] = []
    for (const { itemId, version } of conflicts) {
      if (covered.has(itemId)) continue
      if (this.deps.itemSyncState.noteServerVersion(itemId, version)) {
        this.deps.reconciler.fetchAtNextPoll(itemId)
      } else {
        replaced.push(itemId)
      }
    }

    this.counts.sent += sent
    this.counts.refused += conflicts.length
    this.counts.settledByHeads += covered.size
    this.counts.neededFetch += conflicts.length - covered.size - replaced.length
    // Counts only, for judging how common conflicts are
    log.info('Snapshot uploads this session', { ...this.counts })
    return [...covered, ...replaced]
  }

  /** Records the newer snapshots the docs already have as merged, returning their items */
  private async recordCovered(conflicts: SnapshotConflict[], signal: AbortSignal): Promise<Set<ItemId>> {
    const { docStore, itemSyncState } = this.deps
    const found = await mapWithConcurrency(conflicts, SYNC_BATCH_SIZES.hydrationConcurrency, conflict => (
      this.findCovered(conflict, signal)
    ))
    const covered = found.filter(conflict => conflict !== null)
    if (covered.length === 0) return new Set()
    try {
      // The doc may have the snapshot's changes only in memory (rule 1)
      await docStore.flushToStorage(covered.map(({ itemId }) => itemId))
    } catch (error) {
      log.error('Failed to store docs that have the server\'s newer snapshots; fetching those instead', error)
      return new Set()
    }
    await itemSyncState.recordMerged(covered.map(conflict => ({
      ...conflict,
      doc: docStore.readLoadedDoc(conflict.itemId),
    })))
    return new Set(covered.map(({ itemId }) => itemId))
  }

  private async findCovered({ itemId, version, heads }: SnapshotConflict, signal: AbortSignal): Promise<CoveredConflict | null> {
    checkAlive(signal)
    if (!heads) return null
    try {
      const covered = await findCoveredHeads(this.deps, itemId, heads)
      return covered && { itemId, version, heads: covered.heads }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error
      // Only the snapshot itself can show that an item is broken, so this never quarantines one
      log.debug(`Couldn't check the server's snapshot heads for ${itemId}, fetching it instead`, error)
      return null
    }
  }
}
