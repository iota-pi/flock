import { type ItemId, MAX_ITEM_SIZE_KB } from '@vault/shared'
import type { RecoveryManager } from './RecoveryManager'
import type { ClientEventHub } from './SyncEventHub'
import { createLogger } from '../utils/logger'

const log = createLogger('OversizedItems')

export interface OversizedItemsDeps {
  recoveryManager: Pick<RecoveryManager, 'quarantine' | 'listRecoveryItems'>
  eventHub: Pick<ClientEventHub, 'emit'>
}

/**
 * Quarantines items too large to sync, which the user has to recreate (`recreateOversizedItem`).
 * `ChangeOutbox` finds those with a change too large for a log row, and `SnapshotPusher` those whose
 * snapshot is. They share the items found this session, so each is recorded and warned about only once.
 */
export class OversizedItems {
  private readonly items = new Set<ItemId>()

  constructor(private readonly deps: OversizedItemsDeps) {}

  /** Whether the item has been found oversized this session */
  has(itemId: ItemId): boolean {
    return this.items.has(itemId)
  }

  /** Forgets that the item was found oversized, so finding it again warns again, such as after a retry */
  clear(itemId: ItemId): void {
    this.items.delete(itemId)
  }

  /**
   * Quarantines the item and warns about it, unless that's been done. Returns false if it can't be
   * stored: that isn't thrown, so that it doesn't stop other items syncing, and the caller tries again.
   */
  async quarantine(itemId: ItemId, encryptedSize: number): Promise<boolean> {
    if (this.items.has(itemId)) return true
    // Added before the awaits, so a retry during them still removes it (`clear`)
    this.items.add(itemId)
    // An earlier session quarantined it, and gave the warning then
    if (await this.isQuarantined(itemId)) return true

    const sizeKb = Math.round(encryptedSize / 1024)
    try {
      await this.deps.recoveryManager.quarantine(itemId, 'oversized', { code: 'oversized', sizeKb })
    } catch (error) {
      log.error(`Failed to record the quarantine of item ${itemId}; leaving it to a later poll`, error)
      // Or the next try would take it as quarantined
      this.items.delete(itemId)
      return false
    }

    log.error(`Item ${itemId} is too large to sync (${encryptedSize} bytes encrypted)`)
    this.deps.eventHub.emit({
      type: 'snapshotFailed',
      itemId,
      message: `Snapshot for item ${itemId} (${sizeKb} KB) exceeds the ${MAX_ITEM_SIZE_KB} KB limit. Recreating the item with fresh history is required to resume sync.`,
    })
    return true
  }

  private async isQuarantined(itemId: ItemId): Promise<boolean> {
    try {
      const entries = await this.deps.recoveryManager.listRecoveryItems()
      return entries.some(entry => entry.itemId === itemId && entry.kind === 'oversized')
    } catch (error) {
      log.warn('Failed to read manual recovery entries', error)
      return false
    }
  }
}
