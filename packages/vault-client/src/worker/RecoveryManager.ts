import type { ItemId } from '@vault/shared'
import type { ClientEventHub } from './SyncEventHub'
import {
  type ManualRecoveryDetail,
  type ManualRecoveryEntry,
  type ManualRecoveryKind,
  type ManualRecoveryMatch,
  readManualRecoveryEntries,
  readManualRecoveryCount,
  removeManualRecoveryEntryByItemId,
  removeManualRecoveryEntryIfMatches,
  upsertManualRecoveryEntry,
} from '../shared/manualRecoveryStore'
import type { KeyValueStore } from '../utils/KeyValueStore'
import { createLogger } from '../utils/logger'

const log = createLogger('RecoveryManager')

// Quarantines that a fresh, successfully parsed remote message proves were transient
export const INBOUND_MESSAGE_RESOLVABLE_KINDS: ReadonlySet<ManualRecoveryKind> = new Set(['pullDecryption'])

export interface RecoveryManagerDeps {
  /** The account's manual recovery store, which the session closes when it ends */
  store: KeyValueStore
  eventHub: ClientEventHub
}

type DecryptionFailureKind = Extract<ManualRecoveryKind, 'pullDecryption' | 'snapshotDecryption' | 'localDecryption'>

export interface QuarantineOptions {
  /** The server version that failed, recorded so manifest sync waits for a newer one */
  serverVersion?: number
}

/**
 * Records items for manual recovery and announces changes. The store serialises writes to an item, keeps
 * the stronger kind, and writes nothing for a report that changes nothing, so a failure reported from
 * every poll is recorded and announced once. Every write throws if storage fails, which fails the poll
 * phase that awaits it (rule 4).
 */
export class RecoveryManager {
  constructor(private readonly deps: RecoveryManagerDeps) {}

  async pushRecoveryItems(): Promise<ManualRecoveryEntry[]> {
    try {
      const entries = await readManualRecoveryEntries(this.deps.store)
      this.deps.eventHub.emit({ type: 'recoveryItemsChanged', entries })
      return entries
    } catch (error) {
      log.error('Failed to push recovery entries change', error)
      return []
    }
  }

  async listRecoveryItems(): Promise<ManualRecoveryEntry[]> {
    return await readManualRecoveryEntries(this.deps.store)
  }

  /**
   * Records an item for manual recovery. The detail is stored unsealed, so callers log the error itself
   * rather than passing its message on.
   */
  async quarantine(
    itemId: ItemId,
    kind: ManualRecoveryKind,
    detail: ManualRecoveryDetail,
    options?: QuarantineOptions,
  ): Promise<void> {
    if (!itemId) return

    try {
      const { changed } = await upsertManualRecoveryEntry(
        this.deps.store,
        { itemId, detail, kind, serverVersion: options?.serverVersion },
      )
      if (changed) await this.pushRecoveryItems()
    } catch (err) {
      log.error(`Failed to quarantine item ${itemId}:`, err)
      throw err
    }
  }

  /** Clears the item's entry, whatever its kind, and announces the change */
  async unquarantine(itemId: ItemId): Promise<void> {
    if (!itemId) return

    try {
      await removeManualRecoveryEntryByItemId(this.deps.store, itemId)
    } catch (error) {
      log.error(`Failed to remove manual recovery entry for item ${itemId}:`, error)
      throw error
    }

    await this.pushRecoveryItems()
  }

  /** Clears the items' entries that `match` accepts, leaving any other entry for them in place */
  async resolveQuarantines(itemIds: ItemId[], match: ManualRecoveryMatch): Promise<void> {
    const uniqueItemIds = Array.from(new Set(itemIds.filter(id => Boolean(id))))
    if (uniqueItemIds.length === 0) return

    if (await readManualRecoveryCount(this.deps.store) === 0) return

    let removedAny = false
    for (const itemId of uniqueItemIds) {
      const removed = await removeManualRecoveryEntryIfMatches(this.deps.store, itemId, match)
      if (removed) removedAny = true
    }

    if (removedAny) {
      await this.pushRecoveryItems()
    }
  }

  async reportDecryptionFailure(
    itemId: ItemId,
    kind: DecryptionFailureKind,
    error: unknown,
    options?: Pick<QuarantineOptions, 'serverVersion'>,
  ): Promise<void> {
    log.error('Failed to decrypt item', {
      itemId,
      error,
    })

    await this.quarantine(itemId, kind, { code: 'decryptionFailed' }, options)
  }
}
