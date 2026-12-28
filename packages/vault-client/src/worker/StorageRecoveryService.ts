import { isQuotaError } from '../utils/storageQuota'
import { resetQuotaExceededStatus, registerQuotaReporter } from '../utils/storageManager'
import type { ClientEventHub } from './SyncEventHub'
import type { ChangeOutbox } from './ChangeOutbox'
import type { AutomergeDocStore } from './docStore'
import type { ItemSyncState } from './ItemSyncState'
import type { SnapshotPusher } from './SnapshotPusher'
import type { RetrySaveResult } from './syncProtocol'
import { fireAndForget } from '../utils/fireAndForget'
import { createLogger } from '../utils/logger'
import { errorMessage } from '../utils/errorMessage'
import type { KeyValueStore } from '../utils/KeyValueStore'
import type { SyncSessionState } from './SyncSessionState'

const log = createLogger('StorageRecoveryService')

/** Written to find out whether storage has room again, then removed */
const QUOTA_PROBE_KEY = '__quota_probe__'

class QuotaExceededRetryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QuotaExceededRetryError'
  }
}

export interface StorageRecoveryServiceDeps {
  session: SyncSessionState
  clientEventHub: ClientEventHub
  outbox: Pick<ChangeOutbox, 'markAll'>
  docStore: Pick<AutomergeDocStore, 'flushToStorage'>
  itemSyncState: Pick<ItemSyncState, 'save' | 'listPending' | 'listDirty'>
  snapshotPusher: Pick<SnapshotPusher, 'flushPendingSnapshots'>
  syncMetadata: Pick<KeyValueStore, 'write'>
}

export class StorageRecoveryService {
  private unregisterQuotaReporter: (() => void) | null = null

  constructor(private readonly deps: StorageRecoveryServiceDeps) {}

  /** Registers the global storage handler that reports a quota error to the client */
  start(): void {
    this.unregisterQuotaReporter = registerQuotaReporter(message => {
      log.warn('Storage quota exceeded')
      this.deps.clientEventHub.emit({ type: 'quotaExceeded', message })
    })
  }

  /** Unregisters the global storage handler */
  stop(): void {
    this.unregisterQuotaReporter?.()
  }

  /** Rejects if storage has no room. Two transactions, as one that also removed the key might store nothing. */
  private async probeStorage(): Promise<void> {
    await this.deps.syncMetadata.write({ put: { [QUOTA_PROBE_KEY]: Date.now() } })
    await this.deps.syncMetadata.write({ delete: [QUOTA_PROBE_KEY] })
  }

  /**
   * Saves what failed to save while storage was full, once it has room again: the documents that are
   * pending or queued for a snapshot, then the items' sync records. That covers every edit that may be
   * unsaved: its pending mark is set in memory even if the write fails, and clears only once its doc is
   * stored. The marks may have failed too, so they're written again.
   */
  async retrySave(): Promise<RetrySaveResult> {
    try {
      await rethrowQuota(
        this.probeStorage(),
        'Storage quota is still exceeded. Please free up more space on your device.',
      )
      const { itemSyncState } = this.deps
      const itemIds = Array.from(new Set([...itemSyncState.listPending(), ...itemSyncState.listDirty()]))
      for (const itemId of itemIds) {
        try {
          await this.deps.docStore.flushToStorage([itemId])
        } catch (saveErr) {
          if (isQuotaError(saveErr)) {
            throw new QuotaExceededRetryError('Storage quota is still exceeded while saving documents.')
          }
          log.warn(`Failed to save doc for item ${itemId} during retrySave`, saveErr)
        }
      }
      await rethrowQuota(this.deps.outbox.markAll(itemIds), 'Storage quota is still exceeded while saving changes.')

      await rethrowQuota(
        itemSyncState.save(),
        'Storage quota is still exceeded while saving sync records.',
      )
      if (this.deps.session.isOnline) {
        // Its poll pushes the marks to the log too
        fireAndForget(
          this.deps.snapshotPusher.flushPendingSnapshots(),
          'StorageRecoveryService:flushPendingSnapshots',
        )
      }

      resetQuotaExceededStatus()
      this.deps.clientEventHub.emit({ type: 'quotaResolved' })
      return { success: true }
    } catch (err) {
      if (err instanceof QuotaExceededRetryError) {
        return { success: false, error: err.message }
      }
      log.error('Unexpected error during retrySave', err)
      return { success: false, error: errorMessage(err) || 'Failed to retry save' }
    }
  }
}

/** Settles with `promise`, turning a quota error into a QuotaExceededRetryError with `message` */
async function rethrowQuota(promise: Promise<unknown>, message: string): Promise<void> {
  try {
    await promise
  } catch (err) {
    throw isQuotaError(err) ? new QuotaExceededRetryError(message) : err
  }
}
