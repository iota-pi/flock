import type { MigrationRequiredReason, ReencryptStage, SyncProgress, SyncStatus, VaultDoc, VaultMetadata } from '../shared/types'
import type { ItemId } from '@vault/shared'
import type { ManualRecoveryEntry } from '../shared/manualRecoveryStore'
import { createLogger } from '../utils/logger'

export type ClientEvent =
  | { type: 'ready' }
  | { type: 'statusChange'; status: SyncStatus }
  /** Sent when the number of items waiting to sync or the last sync time changed (see SyncProgressTracker) */
  | { type: 'syncProgress'; progress: SyncProgress }
  | { type: 'itemUpdated'; id: string; item: VaultDoc | null }
  | { type: 'indexUpdated'; itemIds: ItemId[] }
  | { type: 'metadataUpdated'; metadata: VaultMetadata }
  | { type: 'mutationFailed'; mutationType: string; error: string }
  | { type: 'startRequest' }
  | { type: 'finishRequest' }
  | { type: 'authFailure'; message: string }
  | { type: 'recoveryItemsChanged'; entries: ManualRecoveryEntry[] }
  | { type: 'quotaExceeded'; message: string }
  | { type: 'quotaResolved' }
  | { type: 'keyVersionMissing'; kver: string }
  | { type: 'snapshotFailed'; itemId: ItemId; message: string }
  | { type: 'tokenRefreshNeeded' }
  | { type: 'reencryptProgress'; done: number; total: number }
  /** The re-encryption in flight moved to `stage`, or stopped (null) */
  | { type: 'reencryptStage'; stage: ReencryptStage | null }
  | { type: 'migrationRequired'; reason: MigrationRequiredReason }
  /** The worker is about to delete the plaintext stores the sealed ones replaced (see `LegacyHooks.upgradeLocalEncryption`) */
  | { type: 'retiringLegacyStores'; accountId: string }
  /** This device's local data can't be opened. `kver` is the missing key version, if that's the cause. */
  | { type: 'localDataUnavailable'; kver?: string; unpushedChanges: number }
  /** Another tab took over the account, so this worker's session has stopped (see "One active tab" in docs/sync-design.md) */
  | { type: 'displaced' }
  | {
    type: 'workerError'
    error: {
      message: string
      stack?: string
      name?: string
    }
  }

type ClientEventListener = (event: ClientEvent) => void | Promise<void>

const log = createLogger('ClientEventHub')

export class ClientEventHub {
  private readonly listeners = new Set<ClientEventListener>()
  private externalPort: MessagePort | null = null

  subscribe(listener: ClientEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setExternalPort(port: MessagePort | null): void {
    this.externalPort = port
  }

  /**
   * Synchronously dispatches an event to all registered listeners, then forwards it to the
   * main thread via the external MessagePort if one is set.
   *
   * Error handling & execution semantics:
   * - Listener isolation: Synchronous errors thrown by a listener are caught and
   *   logged without aborting dispatch to subsequent listeners.
   * - Asynchronous listeners: Handlers returning a Promise run detached (fire-and-forget).
   *   Rejections are caught and logged asynchronously to prevent unhandled promise
   *   rejections, but they do NOT block execution.
   *
   * @param event The client event to dispatch.
   */
  emit(event: ClientEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        const result = listener(event)
        if (result instanceof Promise) {
          result.catch(err => log.error('Error in local listener:', err))
        }
      } catch (err) {
        log.error('Error in local listener:', err)
      }
    }

    // Distribute to main-thread listener via MessagePort
    if (this.externalPort) {
      try {
        this.externalPort.postMessage(event)
      } catch (err) {
        log.error('Error posting to external port:', err)
      }
    }
  }
}
