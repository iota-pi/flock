import { SYNC_TIMEOUTS } from '../shared/syncConfig'

/**
 * When the dirty items' snapshots are due, as one state value and a pure transition function.
 * `ItemSyncState` holds which items are dirty; `SnapshotSchedule` holds this state and applies the
 * transitions for its callers.
 */

export interface SnapshotDueState {
  /** A debounce after the latest edit, which each edit puts off again */
  debounceDueAt: number | undefined
  /** A max wait after the first edit, which bounds the debounce for steady editing */
  maxWaitDueAt: number | undefined
  /** The earliest due time a request with its own delay asked for, which edits don't put off */
  requestedDueAt: number | undefined
  /** An upload failed, so the next poll tries again without a poll being brought forward */
  retryAtNextPoll: boolean
}

export type SnapshotDueEvent =
  /** An item was queued. With `delayMs`, it's due after that however later edits come. */
  | { type: 'marked'; delayMs?: number }
  /**
   * Make every dirty item due now. During a quota deferral they're due once it ends, unless the
   * caller lifts it (`OutboundQuota.lift`), as a flush does.
   */
  | { type: 'requestNow' }
  /** An upload took every dirty item, so nothing stays due */
  | { type: 'uploadStarted' }
  /** An upload failed, or the server turned it away for a quota, leaving its items dirty for the next poll */
  | { type: 'uploadFailed' }
  /** Items left the queue without an upload: nothing stays due once none is left */
  | { type: 'dequeued' }

export interface SnapshotDueContext {
  now: number
  /** How many items are queued, after the change the event reports */
  dirtyCount: number
  /**
   * Nothing is due before this while outbound writes wait out a quota deferral
   * (`OutboundQuota.deferredUntil`); 0 or absent when they don't
   */
  notBefore?: number
}

export const INITIAL_SNAPSHOT_DUE_STATE: SnapshotDueState = {
  debounceDueAt: undefined,
  maxWaitDueAt: undefined,
  requestedDueAt: undefined,
  retryAtNextPoll: false,
}

function clearDue(state: SnapshotDueState): SnapshotDueState {
  return { ...state, debounceDueAt: undefined, maxWaitDueAt: undefined, requestedDueAt: undefined, retryAtNextPoll: false }
}

/** The next state. Returns `state` itself when nothing changes. */
export function transitionSnapshotDue(
  state: SnapshotDueState,
  event: SnapshotDueEvent,
  ctx: SnapshotDueContext,
): SnapshotDueState {
  const { now } = ctx
  switch (event.type) {
    case 'marked': {
      const maxWaitDueAt = state.maxWaitDueAt ?? now + SYNC_TIMEOUTS.snapshotMaxWait
      if (event.delayMs === undefined) {
        return { ...state, debounceDueAt: now + SYNC_TIMEOUTS.snapshotDebounce, maxWaitDueAt }
      }
      const requestedDueAt = Math.min(state.requestedDueAt ?? Number.POSITIVE_INFINITY, now + event.delayMs)
      return { ...state, requestedDueAt, maxWaitDueAt }
    }

    case 'requestNow':
      return state.requestedDueAt === now ? state : { ...state, requestedDueAt: now }

    case 'uploadStarted':
      return clearDue(state)

    case 'uploadFailed':
      return state.retryAtNextPoll ? state : { ...state, retryAtNextPoll: true }

    case 'dequeued':
      return ctx.dirtyCount === 0 ? clearDue(state) : state
  }
}

/**
 * When the next upload is due, for scheduling a poll, or undefined if none is. An upload left to
 * retry at the next poll doesn't count: it waits for the poll's own cadence or backoff.
 */
export function snapshotDueAt(state: SnapshotDueState, ctx: SnapshotDueContext): number | undefined {
  if (ctx.dirtyCount === 0) return undefined
  const dueAt = Math.min(
    state.debounceDueAt ?? Number.POSITIVE_INFINITY,
    state.maxWaitDueAt ?? Number.POSITIVE_INFINITY,
    state.requestedDueAt ?? Number.POSITIVE_INFINITY,
  )
  return Number.isFinite(dueAt) ? Math.max(dueAt, ctx.notBefore ?? 0) : undefined
}

/** Whether a poll now should upload the dirty items' snapshots */
export function isSnapshotDue(state: SnapshotDueState, ctx: SnapshotDueContext): boolean {
  if (ctx.dirtyCount === 0) return false
  if (state.retryAtNextPoll && !isOutboundDeferred(ctx)) return true
  const dueAt = snapshotDueAt(state, ctx)
  return dueAt !== undefined && dueAt <= ctx.now
}

/** Whether outbound writes are waiting out a quota deferral */
function isOutboundDeferred(ctx: SnapshotDueContext): boolean {
  return ctx.now < (ctx.notBefore ?? 0)
}
