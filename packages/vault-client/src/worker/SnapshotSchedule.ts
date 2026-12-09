import type { ItemId } from '@vault/shared'
import type { ItemSyncState } from './ItemSyncState'
import type { SyncSessionState } from './SyncSessionState'
import {
  INITIAL_SNAPSHOT_DUE_STATE,
  isSnapshotDue,
  snapshotDueAt,
  transitionSnapshotDue,
  type SnapshotDueEvent,
  type SnapshotDueState,
} from './snapshotDue'
import { createLogger } from '../utils/logger'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

const log = createLogger('SnapshotSchedule')

export interface SnapshotScheduleOptions {
  /** The queue of dirty items, which the schedule marks and clears for its callers */
  state: Pick<ItemSyncState, 'markDirty' | 'setSnapshotOnly' | 'clearDirty' | 'queueFlagged' | 'dirtyCount'>
  /** Uploads wait out the session's outbound quota deferral */
  session: Pick<SyncSessionState, 'isShutdown' | 'outboundQuota'>
  /** Called when snapshots may be due sooner than before, so the next poll can be brought forward */
  onDueChanged?: () => void
  now?: () => number
}

/**
 * When the dirty items' snapshots are due. `ItemSyncState` holds which items are dirty; this holds
 * the session's due state (`snapshotDue.ts`) and applies its transitions, marking and clearing items
 * in the state as it goes. It dies with the session, so it has nothing to load or stop.
 */
export class SnapshotSchedule {
  private due: SnapshotDueState = INITIAL_SNAPSHOT_DUE_STATE

  constructor(private readonly deps: SnapshotScheduleOptions) {}

  private context() {
    const now = this.deps.now?.() ?? Date.now()
    return {
      now,
      dirtyCount: this.deps.state.dirtyCount,
      notBefore: this.deps.session.outboundQuota.deferredUntil(now),
    }
  }

  private apply(event: SnapshotDueEvent): void {
    this.due = transitionSnapshotDue(this.due, event, this.context())
  }

  /** Queues the item and makes it due, after `delayMs` if given however later edits come */
  markItemDirty(itemId: ItemId, delayMs?: number): void {
    if (this.deps.session.isShutdown || !itemId) return
    this.deps.state.markDirty(itemId)
    this.apply({ type: 'marked', delayMs })
    this.deps.onDueChanged?.()
  }

  /** Queues every one of the items and makes them due now, as a rewrite does */
  markItemsDirtyNow(itemIds: Iterable<ItemId>): void {
    if (this.deps.session.isShutdown) return
    for (const itemId of itemIds) {
      if (itemId) this.deps.state.markDirty(itemId)
    }
    this.apply({ type: 'marked', delayMs: 0 })
    this.deps.onDueChanged?.()
  }

  /**
   * Records that only a snapshot can deliver the item's changes (`ItemSyncState.setSnapshotOnly`,
   * which queues it) and makes that snapshot due now, without debouncing, so the item's full state
   * is delivered
   */
  markSnapshotOnly(itemId: ItemId): void {
    if (this.deps.session.isShutdown || !itemId) return
    this.deps.state.setSnapshotOnly(itemId)
    this.apply({ type: 'marked', delayMs: 0 })
    this.deps.onDueChanged?.()
  }

  /**
   * Queues the items an earlier session left flagged, once the records have loaded, due after
   * `restoredSnapshotDelay` however later edits come: a fresh debounce could put them off session
   * after session. Returns how many it queued.
   */
  queueRestored(itemIds: Iterable<ItemId>): number {
    if (this.deps.session.isShutdown) return 0
    const count = this.deps.state.queueFlagged(itemIds)
    if (count > 0) {
      log.info(`Startup audit restored ${count} un-snapshotted items to dirty queue`)
      this.apply({ type: 'marked', delayMs: SYNC_TIMEOUTS.restoredSnapshotDelay })
      this.deps.onDueChanged?.()
    }
    return count
  }

  /**
   * Makes every dirty item due now, or once an outbound quota deferral ends. Only the page closing or
   * the user asking lifts the deferral (`OutboundQuota.lift`): a request from inside sync would send
   * another batch to be refused.
   */
  requestNow(): void {
    this.apply({ type: 'requestNow' })
  }

  /** When the next upload is due, for scheduling a poll, or undefined if none is */
  get nextDueAt(): number | undefined {
    return snapshotDueAt(this.due, this.context())
  }

  /** Whether a poll now should upload the dirty items' snapshots */
  isDue(): boolean {
    return isSnapshotDue(this.due, this.context())
  }

  /** Called as an upload starts: it takes every dirty item, so nothing stays due */
  clearDue(): void {
    this.apply({ type: 'uploadStarted' })
  }

  /**
   * Called after an upload failed, so the items it left dirty go up at the next poll, or the first
   * one after an outbound quota deferral
   */
  retryNextPoll(): void {
    this.apply({ type: 'uploadFailed' })
  }

  /** Takes the item out of the queue, clearing its flag, and nothing stays due once none is left */
  deleteDirtyItem(itemId: ItemId): boolean {
    if (this.deps.session.isShutdown || !itemId) return false
    const deleted = this.deps.state.clearDirty(itemId)
    this.apply({ type: 'dequeued' })
    return deleted
  }
}
