import { SYNC_TIMEOUTS } from '../shared/syncConfig'

/**
 * The one quota deferral for the session's outbound writes. A 429 on any of them (a push over the
 * daily log quota, or a snapshot upload over the storage quota) defers them all for
 * `outboundQuotaRetry`: pushes, the snapshot phase's uploads and the rewrite phase's. Inbound work
 * carries on, so polls still read the log. A flush (the page closing or the user asking) or a new
 * rewrite lifts it sooner, as either may find the quota has room again.
 */
export class OutboundQuota {
  private until = 0

  /** Called when the server turned an outbound write away for one of the account's quotas */
  defer(now = Date.now()): void {
    this.until = Math.max(this.until, now + SYNC_TIMEOUTS.outboundQuotaRetry)
  }

  /** Whether outbound writes are waiting out a quota deferral */
  isDeferred(now = Date.now()): boolean {
    return now < this.until
  }

  /** When outbound writes may go again, or 0 if they aren't deferred */
  deferredUntil(now = Date.now()): number {
    return this.isDeferred(now) ? this.until : 0
  }

  /** Ends the deferral, so the next poll tries every outbound write again */
  lift(): void {
    this.until = 0
  }
}
