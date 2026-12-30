import { classifySyncError } from '../utils/errorClassifier'
import type { ItemId } from '@vault/shared'
import type { AutomergeIndexManager } from './docStore/AutomergeIndexManager'
import type { SyncApiClient } from './SyncApiClient'
import type { SyncLogPuller } from './SyncLogPuller'
import { AbortError, checkAlive, untilAborted } from '../utils/abort'
import { AsyncMutex } from '../utils/AsyncMutex'
import { keyVersionNumber } from '../keys/Keyring'
import type { ReencryptResult, ReencryptScope } from '../shared/types'
import { createLogger } from '../utils/logger'
import type { SyncSessionState } from './SyncSessionState'
import type { ItemSyncState } from './ItemSyncState'
import type { SnapshotSchedule } from './SnapshotSchedule'
import { MAX_CONSECUTIVE_SNAPSHOT_FAILURES, type StoredSnapshotDetails } from './SnapshotPusher'

const log = createLogger('SnapshotRewriter')

/**
 * How many polls a rewrite runs before it reports the items still dirty as failed. It matches the
 * failures that quarantine an item, so an item that keeps failing is quarantined within the run, and
 * the bound itself only stops a caller waiting on an item that keeps waiting for the log or its doc.
 * The item stays dirty, so a later poll still rewrites it. It also bounds the polls that catch up first.
 */
export const MAX_REWRITE_POLLS = MAX_CONSECUTIVE_SNAPSHOT_FAILURES

/** One call's options for `SnapshotRewriter.request` */
export interface RewriteRequestOptions extends ReencryptScope {
  onProgress?: (done: number, total: number) => void
  /** Stops this request. Items it has marked stay dirty, so their snapshots still go up. */
  signal?: AbortSignal
}

export interface SnapshotRewriterOptions {
  accountId: string
  /** A rewrite marks its items dirty and requests their upload, so the snapshot phase uploads them */
  schedule: Pick<SnapshotSchedule, 'markItemDirty'>
  /** Which items are still dirty. Saved at once, so a reload keeps the rewrite. */
  state: Pick<ItemSyncState, 'isDirty' | 'flushPendingSave'>
  indexManager: Pick<AutomergeIndexManager, 'listItemIds'>
  apiClient: Pick<SyncApiClient, 'getValidToken' | 'fetchManifest'>
  /** Rewrites need to be online, and a new one lifts the outbound quota deferral (`OutboundQuota`) */
  session: SyncSessionState
  /**
   * Whether catch-up's manifest sync has merged the server's snapshots. The server would refuse a
   * rewrite of any with a newer one this device hasn't merged.
   */
  catchUp: Pick<SyncLogPuller, 'isCaughtUp'>
  /** Runs a poll now, or right after the one in flight, resolving with whether it succeeded */
  runPollNow: () => Promise<boolean>
}

/** The rewrite polling now */
interface Run {
  /** The oldest key version an item counts as rewritten under */
  minVersion: number
  /** The items the server hasn't yet stored a snapshot of under such a key */
  unconfirmed: Set<ItemId>
  reportProgress: () => void
}

/**
 * Rewrites the snapshots the server may still hold under an older data key, re-encrypting them under
 * the active one. It marks the items dirty, requests their upload and polls until the snapshot phase
 * has uploaded them as it does any dirty item. So a rewrite shares the poll's abort, auth pause, quota
 * deferral and per-item pipeline, and since dirty flags are saved, a reload mid-run still uploads
 * what's left. Every build uses the key active then, so marking after a rotation is enough.
 *
 * An item is rewritten once the server stores a snapshot of it under the new key, whichever poll
 * uploads it. The manifest settles any other: it may have been deleted, or rewritten by another device.
 */
export class SnapshotRewriter {
  /** One for each request or `prepare` in flight, which `cancel` aborts */
  private readonly cancellers = new Set<AbortController>()
  /** Requests take turns, so one made during another finds only what that one left */
  private readonly turns = new AsyncMutex()
  private run: Run | null = null

  constructor(private readonly deps: SnapshotRewriterOptions) {}

  /**
   * Stops every request, rejecting its caller. One still waiting has changed nothing. Items already
   * marked stay dirty, so their snapshots still go up, as any dirty item's do.
   */
  cancel(): void {
    const error = new AbortError('Re-encryption cancelled')
    for (const canceller of this.cancellers) {
      canceller.abort(error)
    }
  }

  /**
   * Catches the device up if it's behind, as `request` does first, without rewriting anything. A caller
   * that has to change something before the rewrite (such as rotating the key) calls this first, so
   * that a device that can't catch up stops before that change. Rejects if a poll fails.
   */
  async prepare(): Promise<void> {
    await this.untilCancelled(undefined, signal => this.catchUp(signal))
  }

  /**
   * Rewrites the items the server may hold under a key older than `belowKeyVersion`, resolving with
   * which were rewritten. Rejects if a poll fails or the account's quota holds uploads back; the items
   * stay dirty, so later polls go on with them.
   */
  async request(options: RewriteRequestOptions): Promise<ReencryptResult> {
    checkAlive(options.signal, true, 'Re-encryption aborted')
    if (!this.deps.session.isOnline) {
      throw new Error('Re-encryption aborted: network error (offline)')
    }
    if (!await this.deps.apiClient.getValidToken()) {
      throw new Error('No active session token available')
    }
    return this.untilCancelled(options.signal, signal => (
      untilAborted(this.turns.runExclusive(() => this.rewrite(options, signal)), signal)
    ))
  }

  private async rewrite(options: RewriteRequestOptions, signal: AbortSignal): Promise<ReencryptResult> {
    // Cancelled while it waited its turn
    checkAlive(signal)
    await this.catchUp(signal)
    const minVersion = keyVersionNumber(options.belowKeyVersion)
    const itemIds = await this.listOutdated(minVersion, signal)

    const unconfirmed = new Set(itemIds)
    const reportProgress = () => options.onProgress?.(itemIds.length - unconfirmed.size, itemIds.length)
    reportProgress()
    if (itemIds.length === 0) return { succeeded: [], failed: [] }

    this.run = { minVersion, unconfirmed, reportProgress }
    try {
      for (const itemId of itemIds) this.deps.schedule.markItemDirty(itemId)
      this.deps.state.flushPendingSave()
      // A new request tries once, even while waiting out the quota delay: storage may have freed up
      this.deps.session.outboundQuota.lift()
      await this.pollUntilUploaded(unconfirmed, signal)
    } finally {
      this.run = null
    }

    // Read only for what's unconfirmed: the manifest can be a moment behind the uploads that were
    const outdated = new Set(unconfirmed.size > 0 ? await this.listOutdated(minVersion, signal) : [])
    const failed = itemIds.filter(itemId => unconfirmed.has(itemId) && outdated.has(itemId))
    if (failed.length > 0) log.warn(`${failed.length} snapshots were not re-encrypted`, failed)
    options.onProgress?.(itemIds.length, itemIds.length)
    return {
      succeeded: itemIds.filter(itemId => !failed.includes(itemId)),
      failed: failed.map(itemId => ({ itemId, error: `The snapshot of item ${itemId} was not re-encrypted` })),
    }
  }

  /** Polls until every item is confirmed or has left the queue, or `MAX_REWRITE_POLLS` have run */
  private async pollUntilUploaded(unconfirmed: ReadonlySet<ItemId>, signal: AbortSignal): Promise<void> {
    for (let polls = 0; polls < MAX_REWRITE_POLLS; polls += 1) {
      const succeeded = await untilAborted(this.deps.runPollNow(), signal)
      if (![...unconfirmed].some(itemId => this.deps.state.isDirty(itemId))) return
      if (!succeeded) throw stoppedError()
      if (this.deps.session.outboundQuota.isDeferred()) {
        throw new Error(
          'Re-encryption paused: the account has reached one of its quotas. It will go on once there is room.',
        )
      }
    }
  }

  /** Called with each snapshot the server stored, whichever phase uploaded it */
  onSnapshotStored({ itemId, kver }: StoredSnapshotDetails): void {
    const { run } = this
    // One built before the key rotated is stored under the old key. A tombstone has nothing to re-encrypt.
    if (!run || (kver !== undefined && keyVersionNumber(kver) < run.minVersion)) return
    if (run.unconfirmed.delete(itemId)) run.reportProgress()
  }

  /**
   * Every item but those the manifest shows need no rewrite: deleted ones, and those whose heads,
   * which are encrypted along with their snapshot, have that key version or a newer one. One it can't
   * tell about is listed: a snapshot without heads, or an item the manifest lacks, whose first upload
   * may be in flight under the old key.
   */
  private async listOutdated(minVersion: number, signal: AbortSignal): Promise<ItemId[]> {
    const { accountId, apiClient, indexManager } = this.deps
    const { manifest } = await apiClient.fetchManifest({ account: accountId }, { signal }).catch((error: unknown) => {
      const { isNetwork, isServerError } = classifySyncError(error)
      throw !signal.aborted && (isNetwork || isServerError) ? stoppedError(error) : error
    })
    const upToDate = new Set(
      manifest
        .filter(({ isDeleted, heads }) => isDeleted || (heads && keyVersionNumber(heads.kver) >= minVersion))
        .map(entry => entry.itemId),
    )
    const itemIds = await indexManager.listItemIds()
    checkAlive(signal)
    return itemIds.filter(itemId => !upToDate.has(itemId))
  }

  /** Runs `work` with a signal that aborts with the caller's, or when the rewrite is cancelled */
  private async untilCancelled<T>(outer: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const canceller = new AbortController()
    this.cancellers.add(canceller)
    try {
      return await work(outer ? AbortSignal.any([outer, canceller.signal]) : canceller.signal)
    } finally {
      this.cancellers.delete(canceller)
    }
  }

  /**
   * Polls until the device has caught up: one that hasn't read the log for longer than its TTL (or has
   * reset its sync state) merges the server's snapshots before it rewrites any. Rejects if a poll fails,
   * or if `MAX_REWRITE_POLLS` haven't caught it up. Offline it does nothing, since no poll could run.
   */
  private async catchUp(signal: AbortSignal): Promise<void> {
    if (!this.deps.session.isOnline) return
    for (let polls = 0; !this.deps.catchUp.isCaughtUp; polls += 1) {
      if (polls >= MAX_REWRITE_POLLS || !await untilAborted(this.deps.runPollNow(), signal)) {
        throw new Error('Re-encryption could not start because sync could not finish. Try again once sync is working.')
      }
    }
  }
}

function stoppedError(cause?: unknown): Error {
  return new Error('Re-encryption stopped because sync could not finish. It will go on when sync resumes.', { cause })
}
