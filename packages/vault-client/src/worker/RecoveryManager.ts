import type { ItemId } from '@vault/shared'
import type { ClientEventHub } from './SyncEventHub'
import {
  type ManualRecoveryDetail,
  type ManualRecoveryEntry,
  type ManualRecoveryKind,
  type ManualRecoveryMatch,
  type ReadManualRecoveryOptions,
  readManualRecoveryEntries,
  readManualRecoveryCount,
  removeManualRecoveryEntryById,
  removeManualRecoveryEntryByItemId,
  removeManualRecoveryEntryIfMatches,
  upsertManualRecoveryEntry,
} from '../shared/manualRecoveryStore'
import { normalizeSyncError } from '@vault/shared'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { createLogger } from '../utils/logger'

const log = createLogger('RecoveryManager')

// Quarantines that a fresh, successfully parsed remote message proves were transient
export const INBOUND_MESSAGE_RESOLVABLE_KINDS: ReadonlySet<ManualRecoveryKind> = new Set(['pullDecryption'])

export interface RecoveryManagerDeps {
  accountId: string
  eventHub: ClientEventHub
}

type DecryptionFailureKind = Extract<ManualRecoveryKind, 'pullDecryption' | 'snapshotDecryption' | 'localDecryption'>

export interface QuarantineOptions {
  /** The server version that failed, recorded so manifest sync waits for a newer one */
  serverVersion?: number
}

/**
 * Tracks in-flight quarantines by item and kind, so that a report of one kind never hides another kind
 * for the same item. The store serialises writes to an item and keeps the stronger kind.
 *
 * Decryption failures also have a cooldown by item and kind: they are reported from every poll (and
 * hydration), so without one an item that keeps failing would be written and announced again each time.
 */
export class RecoveryManager {
  private inFlightKinds = new Map<ItemId, Set<ManualRecoveryKind>>()
  private decryptionCooldownUntil = new Map<ItemId, Map<DecryptionFailureKind, number>>()

  constructor(private readonly deps: RecoveryManagerDeps) {}

  private isInFlight(itemId: ItemId, kind?: ManualRecoveryKind): boolean {
    const kinds = this.inFlightKinds.get(itemId)
    if (!kinds) return false
    return kind ? kinds.has(kind) : kinds.size > 0
  }

  private setInFlight(itemId: ItemId, kind: ManualRecoveryKind, inFlight: boolean): void {
    const kinds = this.inFlightKinds.get(itemId) ?? new Set<ManualRecoveryKind>()
    if (inFlight) {
      kinds.add(kind)
      this.inFlightKinds.set(itemId, kinds)
    } else {
      kinds.delete(kind)
      if (kinds.size === 0) this.inFlightKinds.delete(itemId)
    }
  }

  private isDecryptionCoolingDown(itemId: ItemId, kind: DecryptionFailureKind): boolean {
    const byKind = this.decryptionCooldownUntil.get(itemId)
    const cooldownUntil = byKind?.get(kind) ?? 0
    if (cooldownUntil > Date.now()) return true
    byKind?.delete(kind)
    if (byKind?.size === 0) this.decryptionCooldownUntil.delete(itemId)
    return false
  }

  private startDecryptionCooldown(itemId: ItemId, kind: DecryptionFailureKind): void {
    const byKind = this.decryptionCooldownUntil.get(itemId) ?? new Map<DecryptionFailureKind, number>()
    byKind.set(kind, Date.now() + SYNC_TIMEOUTS.recoveryCooldown)
    this.decryptionCooldownUntil.set(itemId, byKind)
  }

  /** Forgets an item's cooldowns and in-flight quarantines of every kind */
  private clearRecoveryState(itemId: ItemId): void {
    this.decryptionCooldownUntil.delete(itemId)
    this.inFlightKinds.delete(itemId)
  }

  resetRecoveryState(): void {
    this.inFlightKinds.clear()
    this.decryptionCooldownUntil.clear()
  }

  async pushRecoveryItems(options?: ReadManualRecoveryOptions): Promise<ManualRecoveryEntry[]> {
    try {
      const entries = await readManualRecoveryEntries(this.deps.accountId, options)
      this.deps.eventHub.emit({ type: 'recoveryItemsChanged', entries })
      return entries
    } catch (error) {
      log.error('Failed to push recovery entries change', error)
      return []
    }
  }

  async listRecoveryItems(options?: ReadManualRecoveryOptions): Promise<ManualRecoveryEntry[]> {
    return await readManualRecoveryEntries(this.deps.accountId, options)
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
    const accountId = this.deps.accountId
    if (!itemId) return

    // A repeat of a kind already being recorded is dropped, but a different kind is recorded too
    if (this.isInFlight(itemId, kind)) return

    this.setInFlight(itemId, kind, true)
    try {
      await upsertManualRecoveryEntry(accountId, { itemId, detail, kind, serverVersion: options?.serverVersion })
      await this.pushRecoveryItems()
    } catch (err) {
      log.error(`Failed to quarantine item ${itemId}:`, err)
      throw err
    } finally {
      this.setInFlight(itemId, kind, false)
    }
  }

  async unquarantine(itemId: ItemId): Promise<void> {
    const accountId = this.deps.accountId
    if (!itemId) return

    try {
      await removeManualRecoveryEntryByItemId(accountId, itemId)
    } catch (error) {
      log.error(`Failed to remove manual recovery entry for item ${itemId}:`, error)
      throw error
    }

    this.clearRecoveryState(itemId)

    await this.pushRecoveryItems()
  }

  /** Clears the items' entries that `match` accepts, leaving any other entry for them in place */
  async resolveQuarantines(itemIds: ItemId[], match: ManualRecoveryMatch): Promise<void> {
    const accountId = this.deps.accountId
    const uniqueItemIds = Array.from(new Set(itemIds.filter(id => Boolean(id))))
    if (uniqueItemIds.length === 0) return

    if (await readManualRecoveryCount(accountId) === 0) return

    let removedAny = false
    for (const itemId of uniqueItemIds) {
      const removed = await removeManualRecoveryEntryIfMatches(accountId, itemId, match)
      if (removed) {
        removedAny = true
        this.clearRecoveryState(itemId)
      }
    }

    if (removedAny) {
      await this.pushRecoveryItems()
    }
  }

  async dismissEntry(entryId: string): Promise<void> {
    const accountId = this.deps.accountId
    if (!entryId) return

    await removeManualRecoveryEntryById(accountId, entryId)
    // The store keys entries by item, so an entry's ID is its item's ID. Without this, a dismissed item
    // that fails again couldn't be reported until its cooldown ran out.
    this.clearRecoveryState(entryId as ItemId)
    await this.pushRecoveryItems()
  }

  async reportDecryptionFailure(
    itemId: ItemId,
    kind: DecryptionFailureKind,
    error: unknown,
    options?: Pick<QuarantineOptions, 'serverVersion'>,
  ): Promise<void> {
    const normalizedError = normalizeSyncError(error)
    log.error('Failed to decrypt item', {
      itemId,
      error: normalizedError,
    })

    if (!itemId || this.isDecryptionCoolingDown(itemId, kind)) return
    try {
      await this.quarantine(itemId, kind, { code: 'decryptionFailed' }, options)
      this.startDecryptionCooldown(itemId, kind)
    } catch (quarantineError) {
      log.error('Failed to record manual recovery entry', quarantineError)
    }
  }
}
