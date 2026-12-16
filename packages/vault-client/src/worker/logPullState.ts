import { SYNC_TIMEOUTS } from '../shared/syncConfig'

/**
 * Where reading the log stands, as one state value and a pure transition function. `SyncLogPuller`
 * owns the cursor and applies entries, and places the manifest syncs it needs on
 * `ManifestSyncManager`, which the poller runs. See "Gaps" in docs/sync-design.md.
 */

export interface LogPullState {
  /** The last page said the log has more rows to read at once */
  hasMorePages: boolean
  /**
   * Catch-up's manifest sync has run, so gaps are expected until a pull reaches the end of the log.
   * Whether a manifest sync is due is `ManifestSyncManager`'s, which holds the puller's asks.
   */
  catchingUp: boolean
}

/**
 * Why a page of the log ended: it was full, the server stopped before a missing row that may only not
 * be visible yet, or the log has no more rows
 */
export type PageEnd = 'morePages' | 'truncated' | 'logEnd'

export type LogPullEvent =
  /** The server's clock showed the device may be behind the log's TTL, so the page was dropped and catch-up asked for */
  | { type: 'pageDropped' }
  /** Catch-up's manifest sync fetched the manifest */
  | { type: 'catchUpSynced' }
  /** A page was applied and stored */
  | { type: 'pageRead'; end: PageEnd }
  /** The position went back to a new device's, so catch-up has to run again */
  | { type: 'rewound' }
  /** The puller is shutting down */
  | { type: 'stop' }

export const INITIAL_LOG_PULL_STATE: LogPullState = { hasMorePages: false, catchingUp: false }

/**
 * Whether this device may be behind the log's TTL by its own record: TTL may have removed rows it
 * never read, and the first visible row may still look contiguous. Catch-up's manifest sync makes up
 * for that, after which gaps are expected until the end of the log. `now` is the server's clock
 * when it's known.
 */
export function isBehindLog(state: LogPullState, lastPullAt: number | null, now: number): boolean {
  if (state.catchingUp) return false
  return lastPullAt === null || now - lastPullAt > SYNC_TIMEOUTS.logCatchUpAge
}

export function transitionLogPull(state: LogPullState, event: LogPullEvent): LogPullState {
  switch (event.type) {
    case 'pageDropped':
      // The dropped page is read again once catch-up's manifest sync has run
      return { ...state, hasMorePages: true }

    case 'catchUpSynced':
      return { ...state, catchingUp: true }

    case 'pageRead':
      return {
        // Reading a truncated page again at once would return the same page (sync rule 4)
        hasMorePages: event.end === 'morePages',
        // Only the end of the log finishes catching up: expired rows may still come before a truncated page's gap
        catchingUp: state.catchingUp && event.end !== 'logEnd',
      }

    case 'rewound':
      return INITIAL_LOG_PULL_STATE

    case 'stop':
      return { ...state, hasMorePages: false }
  }
}
