import type { ItemId } from '@vault/shared'
import type { ItemSyncState } from './ItemSyncState'
import type { SyncSessionState } from './SyncSessionState'

export interface SnapshotScheduleOptions {
  /** The queue of dirty items, which this marks and clears for its callers */
  state: Pick<ItemSyncState, 'markDirty' | 'clearDirty'>
  /** Uploads wait out the session's outbound quota deferral */
  session: Pick<SyncSessionState, 'isShutdown' | 'outboundQuota'>
}

/**
 * Whether the poll's next snapshot phase uploads the dirty items' snapshots. `ItemSyncState` holds
 * which items are dirty. An edit only makes its item dirty (`ItemSyncState.markDirty`), and each
 * manifest sync requests the upload. So does whatever shouldn't wait for one, such as a flush, a
 * rewrite, a recovery action or a failed upload.
 */
export class SnapshotSchedule {
  private requested = false

  constructor(private readonly deps: SnapshotScheduleOptions) {}

  /** Queues the item and requests an upload, for one that shouldn't wait for the next manifest sync */
  markItemDirty(itemId: ItemId): void {
    if (this.deps.session.isShutdown) return
    this.deps.state.markDirty(itemId)
    this.requested = true
  }

  /**
   * Requests an upload of every dirty item, by the next snapshot phase or the first one after a quota
   * deferral. It never brings a poll forward, so a failing upload can't loop polls.
   */
  requestNow(): void {
    this.requested = true
  }

  /**
   * Whether a snapshot phase now would upload. Not during a quota deferral, which only the page closing,
   * the user asking or a new rewrite lifts (`OutboundQuota.lift`): the server would refuse another batch.
   */
  isDue(): boolean {
    return this.requested && !this.deps.session.outboundQuota.isDeferred()
  }

  /**
   * Called by each snapshot phase. Returns whether it should upload, and takes the request if so, even
   * with nothing dirty, or a later edit's snapshot would go up at once.
   */
  takeRequest(): boolean {
    if (!this.isDue()) return false
    this.requested = false
    return true
  }

  /** Takes the item out of the queue, clearing its flag */
  deleteDirtyItem(itemId: ItemId): void {
    if (this.deps.session.isShutdown) return
    this.deps.state.clearDirty(itemId)
  }
}
