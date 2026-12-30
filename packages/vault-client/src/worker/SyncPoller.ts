import type { ChangeOutbox } from './ChangeOutbox'
import type { ItemReconciler } from './ItemReconciler'
import type { LogExchange } from './LogExchange'
import type { ManifestSyncManager } from './ManifestSyncManager'
import type { SnapshotPusher } from './SnapshotPusher'
import type { SyncLogPuller } from './SyncLogPuller'
import type { SyncSessionState } from './SyncSessionState'
import { classifySyncError } from '../utils/errorClassifier'
import { createLogger } from '../utils/logger'

const log = createLogger('SyncPoller')

export type PollOutcome = 'success' | 'failure' | 'auth-failure' | 'no-poll'

export interface SyncPollerDeps {
  session: Pick<SyncSessionState, 'isOperational'>
  puller: Pick<SyncLogPuller, 'isCaughtUp' | 'onCatchUpSynced'>
  /** Reads the log, and carries the outbox's pushes */
  exchange: LogExchange
  /** Pushes pending changes, returning whether a push read the log */
  outbox: Pick<ChangeOutbox, 'pushPending'>
  reconciler: Pick<ItemReconciler, 'runDue'>
  /** Runs catch-up's manifest sync, and those requested or due. Both throw if a request fails. */
  manifestSync: Pick<ManifestSyncManager, 'sync' | 'runDue'>
  /** Uploads the dirty items' snapshots if that was requested, throwing if a request fails */
  snapshots: Pick<SnapshotPusher, 'pushDue'>
}

export class SyncPoller {
  constructor(private readonly deps: SyncPollerDeps) {}

  private get isOperational(): boolean {
    return this.deps.session.isOperational
  }

  /**
   * Runs the poll's phases in order (see "The poll" in docs/sync-design.md). Snapshots go up last:
   * after the pushes that must precede them (S1), and after the manifest syncs have merged the server's
   * newer ones, which it would otherwise refuse to replace. Aborting `signal` cancels the poll, which then reports
   * `'no-poll'`. Polls go through the untracked client, so they don't show as activity in the sync
   * status.
   */
  async executePoll(signal: AbortSignal = new AbortController().signal): Promise<PollOutcome> {
    if (!this.isOperational) return 'no-poll'

    try {
      await this.catchUp(signal)

      if (!await this.deps.outbox.pushPending(signal)) {
        await this.deps.exchange([], async () => {}, signal)
      }

      // The response's clock may have shown the device is behind after all, and nothing may upload till it isn't
      await this.catchUp(signal)
      await this.deps.manifestSync.runDue(signal)
      await this.deps.reconciler.runDue(signal)
      await this.deps.snapshots.pushDue(signal)
      return 'success'
    } catch (error) {
      // Not by the error's name: a storage transaction the browser aborts throws an `AbortError` too (rule 4)
      if (signal.aborted || !this.isOperational) {
        return 'no-poll'
      }

      if (classifySyncError(error).isAuth) {
        log.error('Auth failure during polling', error)
        return 'auth-failure'
      }

      log.error('Polling failed', error)
      return 'failure'
    }
  }

  /**
   * If this device may be behind the log's TTL, runs the manifest sync that merges the server's
   * snapshots, which hold what the expired rows did. If it throws, the device is still behind, so the
   * next poll tries again.
   */
  private async catchUp(signal: AbortSignal): Promise<void> {
    const { puller, manifestSync } = this.deps
    if (puller.isCaughtUp) return
    await manifestSync.sync(signal)
    puller.onCatchUpSynced()
  }
}
