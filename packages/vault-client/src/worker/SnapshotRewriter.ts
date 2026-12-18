import type { AutomergeIndexManager } from './docStore/AutomergeIndexManager'
import type { SyncApiClient } from './SyncApiClient'
import { classifySyncError } from '../utils/errorClassifier'
import { isClientOutdatedError } from '@vault/shared'
import type { SyncLogPuller } from './SyncLogPuller'
import { AbortError, checkAlive, isAbortError, untilAborted, withTimeout } from '../utils/abort'
import { keyVersionNumber } from '../keys/Keyring'
import { errorMessage } from '../utils/errorMessage'
import { fireAndForget } from '../utils/fireAndForget'
import type { ItemId } from '@vault/shared'
import type { ReencryptOptions, ReencryptResult, ReencryptStage } from '../shared/types'
import { ReencryptionWaitError } from '../shared/reencryptionWaitError'
import { createLogger } from '../utils/logger'
import type { SyncSessionState } from './SyncSessionState'
import type { ItemSyncState } from './ItemSyncState'
import type { SnapshotSchedule } from './SnapshotSchedule'
import { MAX_CONSECUTIVE_SNAPSHOT_FAILURES, type StoredSnapshotDetails } from './SnapshotPusher'

const log = createLogger('SnapshotRewriter')

/**
 * How many polls' snapshot phases a pass waits for an item before it reports the item failed. It
 * matches the failures that quarantine an item, so an item that keeps failing is quarantined within
 * the pass, and the bound itself only stops a caller waiting on an item that keeps waiting for the
 * log or its doc. The item stays dirty, so a later poll still rewrites it.
 */
export const MAX_REWRITE_ATTEMPTS = MAX_CONSECUTIVE_SNAPSHOT_FAILURES

/** One call's options for `SnapshotRewriter.request` */
export interface RewriteRequestOptions extends ReencryptOptions {
  onProgress?: (done: number, total: number) => void
  /** Stops this caller waiting. The rewrite goes on for any other caller; `cancel` stops it. */
  signal?: AbortSignal
}

export interface SnapshotRewriterOptions {
  accountId: string
  /** A rewrite marks every item dirty, due now, so the snapshot phase uploads it */
  schedule: Pick<SnapshotSchedule, 'markItemsDirtyNow'>
  /** Which items are still dirty, and the tick each was marked at. Saved at once, so a reload keeps the rewrite. */
  state: Pick<ItemSyncState, 'getDirtyTick' | 'flushPendingSave'>
  indexManager: Pick<AutomergeIndexManager, 'listItemIds'>
  /** `fetchManifest` says which key version each item's snapshot on the server is encrypted with */
  apiClient: Pick<SyncApiClient, 'getValidToken' | 'fetchManifest'>
  /**
   * Rewrites run in the session's polls, while online. They wait out its outbound quota deferral
   * (`OutboundQuota`), which a refused upload or push sets, as the snapshot phase does.
   */
  session: SyncSessionState
  /**
   * Whether catch-up's manifest sync has merged the server's snapshots. A rewrite before then could
   * replace a snapshot with one that lacks what only that snapshot holds.
   */
  catchUp: Pick<SyncLogPuller, 'isCaughtUp' | 'whenCaughtUp'>
  /** Runs a poll now, or right after the one in flight, resolving once it has finished */
  runPollNow: () => Promise<void>
  /** Called whenever the rewrite's stage changes, and with null once it stops */
  onStage?: (stage: ReencryptStage | null) => void
}

interface Waiter {
  resolve: (result: ReencryptResult) => void
  reject: (error: unknown) => void
  onProgress?: (done: number, total: number) => void
  settled: boolean
}

/** A rewrite of the items requested, and the callers waiting for it */
interface Pass {
  /** The items not yet rewritten, each with the dirty tick the pass marked it at */
  pending: Map<ItemId, number>
  /** Why the snapshot phase gave up on an item (oversized, or quarantined), until the pass settles it */
  abandoned: Map<ItemId, string>
  result: ReencryptResult
  total: number
  /** How many polls' snapshot phases have run for the pass */
  polls: number
  /** Whether this poll's snapshot phase started after the pass marked its items */
  phaseStarted: boolean
  waiters: Set<Waiter>
}

/**
 * Rewrites items' snapshots, re-encrypting them under the active data key: every item's, or only those
 * the server may still hold under an older key (`belowKeyVersion`). A request marks the items dirty, due now, and asks for a poll, whose snapshot phase builds and uploads them as it does any
 * dirty item. So a rewrite shares the poll's abort, auth pause and backoff (sync rule 4), its quota
 * deferral, and its per-item pipeline, and since dirty flags are saved, a reload mid-pass still
 * uploads what's left. Every build uses the key active then, so marking after a rotation is enough.
 *
 * The pass follows the items: one is rewritten once the server stores a snapshot built at or after the
 * tick the pass marked it at, or once it leaves the queue without one for a reason other than failing
 * (a manifest delete, where the server's tombstone holds nothing to re-encrypt). One the snapshot phase
 * gave up on (oversized or quarantined) fails, as does one still dirty after `MAX_REWRITE_ATTEMPTS`
 * polls. The poll's rewrite phase (`runDue`, after the snapshot phase) settles them, and the callers
 * waiting once none is left.
 */
export class SnapshotRewriter {
  /** One for each request that hasn't marked its items yet, or `prepare`, which `cancel` aborts */
  private readonly cancellers = new Set<AbortController>()
  private pass: Pass | null = null
  private currentStage: ReencryptStage | null = null

  constructor(private readonly deps: SnapshotRewriterOptions) {}

  /** What the rewrite is doing, or null when none is waiting or under way */
  get stage(): ReencryptStage | null {
    return this.currentStage
  }

  /**
   * Stops the rewrite: a request still waiting has changed nothing, and every caller waiting is
   * rejected. Items already marked stay dirty, so their snapshots still go up, as any dirty item's do.
   */
  cancel(): void {
    const error = new AbortError('Re-encryption cancelled')
    for (const canceller of this.cancellers) {
      canceller.abort(error)
    }
    const pass = this.pass
    this.pass = null
    if (pass) this.rejectWaiters(pass, error)
    this.setStage(null)
  }

  /**
   * Waits until a rewrite could run, as `request` does first, without rewriting anything. A caller
   * that has to change something before the rewrite (such as rotating the key) calls this first, so
   * that a device that can't push stops before that change.
   */
  async prepare(options: ReencryptOptions & { signal?: AbortSignal } = {}): Promise<void> {
    try {
      await this.untilCancelled(options.signal, signal => this.waitUntilRewritesCanRun(signal, options.waitTimeoutMs))
    } finally {
      this.restoreStage()
    }
  }

  /**
   * Rewrites every item, or with `belowKeyVersion` those the server may hold under an older key,
   * resolving with what was rewritten once the poll that settles the last item has finished. A request
   * made while another is under way starts the pass again over its own items (a key may have rotated
   * since) and any the other hasn't rewritten, and both callers get its result.
   */
  async request(options: RewriteRequestOptions = {}): Promise<ReencryptResult> {
    const { onProgress, signal } = options
    checkAlive(signal, true, 'Re-encryption aborted')
    if (!this.deps.session.isOnline) {
      throw new Error('Re-encryption aborted: network error (offline)')
    }
    if (!await this.deps.apiClient.getValidToken()) {
      throw new Error('No active session token available')
    }

    let itemIds: ItemId[]
    try {
      itemIds = await this.untilCancelled(signal, async waitSignal => {
        await this.waitUntilRewritesCanRun(waitSignal, options.waitTimeoutMs)
        return this.listItemsToRewrite(options.belowKeyVersion, waitSignal)
      })
    } catch (error) {
      this.restoreStage()
      throw error
    }
    const pass = this.startPass(itemIds)

    const waiter: Waiter = { resolve: () => {}, reject: () => {}, onProgress, settled: false }
    const settledPromise = new Promise<ReencryptResult>((resolve, reject) => {
      waiter.resolve = resolve
      waiter.reject = reject
    })
    pass.waiters.add(waiter)

    if (itemIds.length === 0) {
      this.finishPass(pass)
    } else {
      // A new request tries once, even while waiting out the quota delay: storage may have freed up
      this.deps.session.outboundQuota.lift()
      fireAndForget(
        this.deps.runPollNow().finally(() => {
          // No poll can run (another tab leads, it went offline, it stopped). Otherwise a poll
          // that stops or fails rejects the waiters itself (`onPollStopped`).
          if (!waiter.settled && !this.deps.session.isOperational) {
            this.settle(waiter, () => waiter.reject(new Error(
              'Re-encryption could not run: sync stopped before it finished. It will go on when sync resumes.',
            )))
            this.pass?.waiters.delete(waiter)
          }
        }),
        'SnapshotRewriter:runPollNow',
      )
    }

    if (!signal) return settledPromise
    return untilAborted(settledPromise, signal).catch(error => {
      if (signal.aborted) {
        waiter.settled = true
        this.pass?.waiters.delete(waiter)
      }
      throw error
    })
  }

  /**
   * Every item, or with `belowKeyVersion` all but those the manifest shows need no rewrite: deleted
   * ones, and those whose heads, which are encrypted along with their snapshot, have that key version
   * or a newer one. One it can't tell about is listed: a snapshot without heads, or an item the
   * manifest lacks, whose first upload may be in flight under the old key. So are the items the pass
   * under way hasn't rewritten, since this request's pass replaces it.
   */
  private async listItemsToRewrite(belowKeyVersion: string | undefined, signal: AbortSignal): Promise<ItemId[]> {
    let upToDate = new Set<ItemId>()
    if (belowKeyVersion !== undefined) {
      const { accountId, apiClient } = this.deps
      const { manifest } = await apiClient.fetchManifest({ account: accountId }, { signal }).catch((error: unknown) => {
        throw signal.aborted ? error : waiterError(error, 'Nothing more was re-encrypted.')
      })
      const minVersion = keyVersionNumber(belowKeyVersion)
      upToDate = new Set(
        manifest
          .filter(({ isDeleted, heads }) => isDeleted || (heads && keyVersionNumber(heads.kver) >= minVersion))
          .map(entry => entry.itemId),
      )
    }
    const itemIds = await this.deps.indexManager.listItemIds()
    checkAlive(signal, true, 'Re-encryption aborted')
    for (const itemId of this.pass?.pending.keys() ?? []) upToDate.delete(itemId)
    for (const { itemId } of this.pass?.result.failed ?? []) upToDate.delete(itemId)
    return itemIds.filter(itemId => !upToDate.has(itemId))
  }

  /** Called with each snapshot the server stored, whichever phase uploaded it */
  onSnapshotStored({ itemId, tick }: StoredSnapshotDetails): void {
    const pass = this.pass
    const markedAt = pass?.pending.get(itemId)
    // A snapshot built before the pass marked the item may hold the old key
    if (!pass || markedAt === undefined || tick < markedAt) return
    pass.pending.delete(itemId)
    pass.abandoned.delete(itemId)
    pass.result.succeeded.push(itemId)
    this.reportProgress(pass)
  }

  /** Called when the snapshot phase gives up on an item, taking it out of the queue */
  onSnapshotAbandoned(itemId: ItemId, reason: string): void {
    if (this.pass?.pending.has(itemId)) this.pass.abandoned.set(itemId, reason)
  }

  /**
   * Called as a poll's snapshot phase starts. Only a poll whose snapshot phase started after the pass
   * marked its items counts towards `MAX_REWRITE_ATTEMPTS`, not one already past it.
   */
  beforeSnapshotPhase(): void {
    if (this.pass) this.pass.phaseStarted = true
  }

  /**
   * The poll's rewrite phase, after the snapshot phase: settles the items that phase has finished
   * with, and the callers waiting once none is left. Skips the poll until the device has caught up,
   * as the snapshot phase does, since that phase uploaded nothing.
   *
   * The server turning uploads away for the account's quota (429) isn't the poll's failure, since
   * pulls still work: the callers waiting are rejected, and the items stay dirty until the quota
   * delay (`OutboundQuota`) is over, as any dirty item does.
   */
  runDue(): void {
    const pass = this.pass
    if (!pass) return
    if (!this.deps.session.isOperational || !this.deps.catchUp.isCaughtUp) return
    if (this.deps.session.outboundQuota.isDeferred()) {
      this.rejectWaiters(pass, quotaWaiterError())
      return
    }

    if (pass.phaseStarted) pass.polls += 1
    pass.phaseStarted = false
    for (const itemId of pass.pending.keys()) {
      if (this.deps.state.getDirtyTick(itemId) !== undefined) continue
      // It left the queue with no snapshot stored since the pass marked it
      pass.pending.delete(itemId)
      const reason = pass.abandoned.get(itemId)
      if (reason === undefined) {
        pass.result.succeeded.push(itemId)
      } else {
        log.error(reason)
        pass.result.failed.push({ itemId, error: reason })
      }
    }
    if (pass.polls >= MAX_REWRITE_ATTEMPTS) {
      for (const itemId of pass.pending.keys()) {
        const error = `The snapshot of item ${itemId} is still waiting to upload after ${pass.polls} polls; a later poll will rewrite it`
        log.warn(error)
        pass.result.failed.push({ itemId, error })
      }
      pass.pending.clear()
    }

    if (pass.pending.size === 0) {
      this.finishPass(pass)
    } else {
      this.reportProgress(pass)
    }
  }

  /**
   * Called when a poll stops or fails, wherever it did: the callers waiting are rejected, as they'd
   * otherwise wait out the backoff, and the items stay dirty for the next poll.
   */
  onPollStopped(error: unknown): void {
    if (this.pass) this.rejectWaiters(this.pass, waiterError(error))
  }

  /**
   * Marks the items dirty, due now, and saves the flags at once so a reload keeps them. The pass
   * follows each item from the tick it was marked at.
   */
  private startPass(itemIds: ItemId[]): Pass {
    this.deps.schedule.markItemsDirtyNow(itemIds)
    this.deps.state.flushPendingSave()
    const pending = new Map(itemIds.map(itemId => [itemId, this.deps.state.getDirtyTick(itemId) ?? 0]))
    const pass: Pass = {
      pending,
      abandoned: new Map(),
      result: { succeeded: [], failed: [] },
      total: itemIds.length,
      polls: 0,
      phaseStarted: false,
      waiters: this.pass?.waiters ?? new Set(),
    }
    this.pass = pass
    if (itemIds.length > 0) this.setStage('reencrypting')
    return pass
  }

  private finishPass(pass: Pass): void {
    this.reportProgress(pass)
    if (this.pass === pass) {
      this.pass = null
      this.setStage(null)
    }
    for (const waiter of pass.waiters) {
      this.settle(waiter, () => waiter.resolve(pass.result))
    }
    pass.waiters.clear()
  }

  private rejectWaiters(pass: Pass, error: unknown): void {
    for (const waiter of pass.waiters) {
      this.settle(waiter, () => waiter.reject(error))
    }
    pass.waiters.clear()
  }

  private settle(waiter: Waiter, settle: () => void): void {
    if (waiter.settled) return
    waiter.settled = true
    settle()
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
   * A rewrite runs in the session's polls, once the device has caught up: a device that hasn't read
   * the log for longer than its TTL (or has reset its sync state) merges the server's snapshots
   * first. Offline there's nothing to wait for. With `timeoutMs`, each wait gives up with a
   * `ReencryptionWaitError`.
   */
  private async waitUntilRewritesCanRun(signal: AbortSignal, timeoutMs?: number): Promise<void> {
    if (!this.deps.session.isOnline || this.deps.catchUp.isCaughtUp) return
    this.setStage('waitingForSync')
    await this.waitUntilCaughtUp(signal, timeoutMs)
  }

  /** Puts the stage back once a wait ends without starting a pass */
  private restoreStage(): void {
    this.setStage(this.pass ? 'reencrypting' : null)
  }

  private async waitUntilCaughtUp(signal: AbortSignal, timeoutMs: number | undefined): Promise<void> {
    const wait = (waitSignal?: AbortSignal) => this.deps.catchUp.whenCaughtUp(waitSignal)
    if (timeoutMs === undefined) {
      await wait(signal)
      return
    }
    try {
      await withTimeout(timeoutMs, wait, { signal })
    } catch (error) {
      // Only the timeout aborts without the caller's signal
      if (!signal.aborted && isAbortError(error)) {
        throw new ReencryptionWaitError('waitingForSync')
      }
      throw error
    }
  }

  private setStage(stage: ReencryptStage | null): void {
    if (this.currentStage === stage) return
    this.currentStage = stage
    try {
      this.deps.onStage?.(stage)
    } catch {
      // Ignore
    }
  }

  /** Reports progress to every caller waiting on the pass */
  private reportProgress(pass: Pass): void {
    const done = pass.result.succeeded.length + pass.result.failed.length
    for (const waiter of pass.waiters) {
      try {
        waiter.onProgress?.(done, pass.total)
      } catch {
        // Ignore
      }
    }
  }
}

/** What the callers waiting see when a poll fails or stops, or the manifest can't be fetched */
function waiterError(error: unknown, outcome = 'It will go on when sync resumes.'): unknown {
  if (isAbortError(error)) return error
  const classified = classifySyncError(error)
  if (classified.isAuth || isClientOutdatedError(error)) return error
  if (classified.isNetwork || classified.isServerError) {
    const errorType = classified.isServerError ? 'server error' : 'network error'
    return new Error(
      `Re-encryption aborted: ${errorType} (${classified.message || errorMessage(error)}). ${outcome}`,
      { cause: error },
    )
  }
  return error
}

/** What the callers waiting see when the server turns uploads away for the account's storage quota */
function quotaWaiterError(): Error {
  return new Error(
    'Re-encryption paused: the account has reached one of its quotas. It will go on once there is room.',
  )
}
