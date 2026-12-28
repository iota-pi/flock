
import type { VaultDoc } from '../shared/types'
import type { AutomergeDocStore, AutomergeIndexManager } from './docStore'
import type { ItemSyncState, MergedSnapshot } from './ItemSyncState'
import type { SnapshotSchedule } from './SnapshotSchedule'
import type { CryptoResult } from '../keys/crypto'
import type { KeyProvider } from '../keys/Keyring'
import { decryptWithKeyResolution } from './utils/decryptWithKeyResolution'
import type { FetchedItem, ItemId } from '@vault/shared'
import type { SyncApiClient } from './SyncApiClient'
import type { StoreItemsOptions } from './ItemOperations'
import { checkAlive, isAbortError } from '../utils/abort'
import { classifySyncError, isRequestFailure } from '../utils/errorClassifier'
import { mapWithConcurrency } from '@vault/shared'
import { difference } from 'lodash-es'
import { SYNC_BATCH_SIZES, SYNC_TIMEOUTS } from '../shared/syncConfig'
import type { LegacyHooks } from './domain'
import type { SyncSessionState } from './SyncSessionState'
import { createLogger } from '../utils/logger'

const log = createLogger('ManifestHydrator')

const KEY_WAIT_TIMEOUT_MS = SYNC_TIMEOUTS.hydrationKeyWait

export type HydrateItemResult =
  | {
    status: 'success'
    itemId: ItemId
    /** The item to list in the index, once its doc is stored */
    hydratedId?: ItemId
    /** The item to tombstone in the index, once its doc is stored */
    deletedId?: ItemId
    /** Whether the server has the item deleted, which has to be applied here */
    isServerDelete?: boolean
    /** Content decoded from a legacy format, which has to be uploaded as a snapshot */
    legacySnapshot?: VaultDoc
    /** What to record once the doc is stored */
    merged: Pick<MergedSnapshot, 'itemId' | 'version' | 'heads'>
  }
  | {
    status: 'decryption_failure'
    itemId: ItemId
    /** The version of the snapshot that failed */
    serverVersion: number
    error: Error
  }
  | {
    status: 'error'
    itemId: ItemId
    /** The version of the snapshot that failed */
    serverVersion: number
    error: unknown
  }
  | {
    /**
     * The snapshot's key version isn't loaded yet, or the vault is locked. Not a corrupt item: it is
     * fetched again later.
     */
    status: 'key_unavailable'
    itemId: ItemId
  }
  | {
    /** A legacy row, and the app has no `decodeLegacyItem` hook: only its migration app can read it */
    status: 'migration_required'
    itemId: ItemId
  }

/**
 * What came of fetching an item: its server copy `merged` (or is deleted) and is stored, it was
 * `quarantined` for that copy, or it's still `unmerged`, such as one whose key hasn't come or that the
 * server left out, and another fetch may merge it
 */
export type FetchOutcome = 'merged' | 'quarantined' | 'unmerged'

export interface ManifestHydratorDeps {
  accountId: string
  /** Nothing starts once the session is shutting down */
  session: Pick<SyncSessionState, 'isShutdown'>
  apiClient: SyncApiClient
  docStore: AutomergeDocStore
  indexManager: Pick<AutomergeIndexManager, 'listItemIds' | 'listTombstoneIds' | 'addItemIds' | 'removeItemIds'>
  itemSyncState: Pick<ItemSyncState, 'recordMerged'>
  snapshotSchedule: Pick<SnapshotSchedule, 'markItemDirty'>
  keys: KeyProvider
  /** Stores decoded legacy items, returning the ones it couldn't store */
  storeItems: (items: VaultDoc[], options?: StoreItemsOptions) => Promise<ItemId[]>
  /** Applies deletes the server has, returning the items it couldn't (`ItemOperations.applyServerDeletes`) */
  applyServerDeletes: (itemIds: ItemId[]) => Promise<ItemId[]>
  /**
   * Records an item whose snapshot didn't decrypt, with the version that failed. Awaited once the rest
   * of the batch is stored; a failure fails the fetch in the end, so the poll fails and the item is
   * fetched again.
   */
  onDecryptionFailure?: (itemId: ItemId, error: unknown, serverVersion?: number) => Promise<void>
  /**
   * Called with the items whose server copy merged and is stored (or is deleted), to clear the
   * quarantines a fetch of that copy resolves. Awaited before they're recorded as merged, and a
   * failure fails the fetch, so the items are fetched, and their quarantines cleared, again.
   */
  onItemsSettled?: (itemIds: ItemId[]) => Promise<void>
  /**
   * Called with an item whose doc has changes the snapshot merged into it lacks, resolving once its
   * pending mark is stored. A failure fails the item, so its snapshot is merged, and the mark written, again.
   */
  onLocalChangesFound?: (itemId: ItemId) => Promise<void>
  onKeyVersionMissing?: (kver: string) => void
  decodeLegacyItem?: LegacyHooks['decodeLegacyItem']
  /**
   * Called once per batch that contains legacy rows when there is no `decodeLegacyItem` hook. Such
   * rows are skipped rather than quarantined, so the app's migration app can still decode them.
   */
  onMigrationRequired?: () => void
  /**
   * Called for an item that failed to hydrate with an error (not a decryption failure or a missing
   * key) at `REPEATED_ERROR_LIMIT` fetches in a row, to quarantine it. Otherwise it would fail every
   * sync, and no sync would ever count as complete. Awaited like `onDecryptionFailure`.
   */
  onRepeatedHydrationError?: (itemId: ItemId, error: unknown, serverVersion?: number) => Promise<void>
}

/** Fetches in a row an item may fail to hydrate with an error before it's quarantined */
export const REPEATED_ERROR_LIMIT = 3

export class ManifestHydrator {
  /** Each item's hydration errors in a row this session. Any other outcome clears its count. */
  private readonly consecutiveErrors = new Map<ItemId, number>()

  constructor(private readonly deps: ManifestHydratorDeps) {}

  private isAlive(): boolean {
    return !this.deps.session.isShutdown
  }

  /**
   * Fetches items' snapshots and merges them into their docs. It stores each response before asking for
   * the next, and yields what came of its items then, so a later request that fails loses nothing.
   *
   * Throws if a request fails as a whole (see `isRequestFailure`) or a quarantine can't be cleared. A
   * quarantine that can't be recorded throws too, but only once every item has been fetched, and leaves
   * its item out of what's yielded.
   */
  async *fetchSnapshots(itemIds: ItemId[], signal?: AbortSignal): AsyncGenerator<Map<ItemId, FetchOutcome>, void> {
    const queue = [...itemIds]
    const reportErrors: unknown[] = []
    while (queue.length > 0) {
      checkAlive(signal, () => this.isAlive())
      const batch = queue.splice(0, SYNC_BATCH_SIZES.hydrationFetch)
      const { items, deferred } = await this.requestBatch(batch, signal)
      checkAlive(signal, () => this.isAlive())
      // Items over the server's response limit go in the next request
      queue.unshift(...deferred)
      const outcomes = new Map<ItemId, FetchOutcome>(difference(batch, deferred).map(itemId => [itemId, 'unmerged']))
      reportErrors.push(...await this.mergeBatch(items, outcomes, signal))
      yield outcomes
    }
    if (reportErrors.length > 0) throw reportErrors[0]
  }

  /**
   * Requests a batch of snapshots, returning those the server sent and the items to ask for again. An
   * outage, a rejected session or an outdated build throws, so the poll backs off (rule 4). Any other
   * error counts against the batch's items.
   */
  private async requestBatch(
    batch: ItemId[],
    signal?: AbortSignal,
  ): Promise<{ items: FetchedItem[]; deferred: ItemId[] }> {
    try {
      const response = await this.deps.apiClient.fetchSnapshotsByIds(
        { account: this.deps.accountId, itemIds: batch },
        { signal },
      )
      const requested = new Set(batch)
      const deferred = (response.deferred ?? []).filter(itemId => requested.has(itemId))
      if (deferred.length < batch.length) return { items: response.items, deferred }
      log.error('The server deferred every item of a snapshot batch', { batch })
      return { items: response.items, deferred: [] }
    } catch (error) {
      if (signal?.aborted || isAbortError(error) || isRequestFailure(error)) throw error
      log.error('Failed to fetch snapshot batch', { batch, error })
      return { items: [], deferred: [] }
    }
  }

  /**
   * Merges a response's items, sets their `outcomes` and records what they need. Returns the errors of
   * the quarantines it couldn't record, whose items it takes out of `outcomes`.
   */
  private async mergeBatch(
    items: FetchedItem[],
    outcomes: Map<ItemId, FetchOutcome>,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const knownSet = new Set(await this.deps.indexManager.listItemIds())
    const tombstoneSet = new Set(await this.deps.indexManager.listTombstoneIds())
    const succeeded: Array<Extract<HydrateItemResult, { status: 'success' }>> = []
    // Run last, so a recovery store that can't be written doesn't keep the other items from being stored
    const failureReports = new Map<ItemId, () => Promise<void>>()
    let hasMigrationRequired = false

    const recordError = (itemId: ItemId, error: unknown, serverVersion: number) => {
      log.error('Failed to hydrate fetched item envelope', { itemId, error })
      const errors = (this.consecutiveErrors.get(itemId) ?? 0) + 1
      this.consecutiveErrors.set(itemId, errors)
      if (errors < REPEATED_ERROR_LIMIT) return
      failureReports.set(itemId, async () => {
        await this.deps.onRepeatedHydrationError?.(itemId, error, serverVersion)
        // Only once it's recorded, so a report that failed is made again at the next failure
        this.consecutiveErrors.delete(itemId)
      })
    }

    const results = await mapWithConcurrency(
      items,
      SYNC_BATCH_SIZES.hydrationConcurrency,
      // hydrateRemoteItem catches its own errors, so only an abort from checkAlive rejects here
      item => {
        checkAlive(signal, () => this.isAlive())
        return this.hydrateRemoteItem(item, knownSet, tombstoneSet)
      },
    )

    for (const result of results) {
      // A success counts once it's stored, below
      if (result.status !== 'error' && result.status !== 'success') this.consecutiveErrors.delete(result.itemId)
      switch (result.status) {
        case 'success':
          succeeded.push(result)
          break
        case 'decryption_failure':
          log.warn(
            `Item ${result.itemId} could not be decrypted; quarantining to manual recovery`,
          )
          failureReports.set(result.itemId, async () => {
            await this.deps.onDecryptionFailure?.(result.itemId, result.error, result.serverVersion)
          })
          break
        case 'error':
          recordError(result.itemId, result.error, result.serverVersion)
          break
        case 'key_unavailable':
          // Not quarantined, so it's fetched again
          log.warn(`Item ${result.itemId} waits for its key; will fetch it again later`)
          break
        case 'migration_required':
          hasMigrationRequired = true
          break
      }
    }

    if (hasMigrationRequired) {
      this.deps.onMigrationRequired?.()
    }

    const notStored = new Set<ItemId>()
    const deletedIds = succeeded.filter(result => result.isServerDelete).map(result => result.itemId)
    if (deletedIds.length > 0) {
      for (const itemId of await this.deps.applyServerDeletes(deletedIds)) notStored.add(itemId)
    }

    const legacySnapshots = succeeded.flatMap(({ legacySnapshot }) => (legacySnapshot ? [legacySnapshot] : []))
    if (legacySnapshots.length > 0) {
      for (const itemId of await this.deps.storeItems(legacySnapshots, { markDirty: true })) notStored.add(itemId)
    }

    // Only what was stored counts as merged. The rest are fetched again, as after any other error.
    const stored = succeeded.filter(({ merged }) => !notStored.has(merged.itemId))
    for (const { itemId, merged } of succeeded) {
      if (notStored.has(merged.itemId)) {
        recordError(itemId, new Error('Failed to store the hydrated item'), merged.version)
      } else {
        this.consecutiveErrors.delete(itemId)
      }
    }
    const merged = stored.map(result => result.merged)
    const hydratedIds = stored.flatMap(({ hydratedId }) => (hydratedId ? [hydratedId] : []))
    const tombstonedIds = stored.flatMap(({ deletedId }) => (deletedId ? [deletedId] : []))
    /** The items whose server copy merged, or is deleted */
    const settled = stored.map(({ itemId }) => itemId)

    // The docs must be in storage before the index lists or tombstones them, their base versions say this device
    // has the snapshot, or their server heads move. Otherwise a crash before the docs are
    // stored leaves an item whose snapshot is never fetched again (rule 1), or heads whose changes it lacks.
    // Deletes are stored already, except for docs that can't be opened, which mustn't be written.
    const changedIds = [...new Set(stored.filter(result => !result.isServerDelete).map(result => result.merged.itemId))]
    try {
      await this.deps.docStore.flushToStorage(changedIds)
    } catch (error) {
      log.error('Failed to store hydrated docs; will fetch them again', { error })
      return this.reportFailures(failureReports, outcomes)
    }

    if (hydratedIds.length > 0) {
      await this.deps.indexManager.addItemIds(hydratedIds)
    }
    if (tombstonedIds.length > 0) {
      await this.deps.indexManager.removeItemIds(tombstonedIds)
    }

    // Before recording the base versions, which would stop the items being fetched again if this fails
    if (settled.length > 0) {
      await this.deps.onItemsSettled?.(settled)
    }

    if (merged.length > 0) {
      await this.deps.itemSyncState.recordMerged(
        merged.map(snapshot => ({ ...snapshot, doc: this.deps.docStore.readLoadedDoc(snapshot.itemId) })),
      )
    }

    for (const itemId of settled) outcomes.set(itemId, 'merged')
    return this.reportFailures(failureReports, outcomes)
  }

  private async reportFailures(
    reports: Map<ItemId, () => Promise<void>>,
    outcomes: Map<ItemId, FetchOutcome>,
  ): Promise<unknown[]> {
    const errors: unknown[] = []
    for (const [itemId, report] of reports) {
      try {
        await report()
        outcomes.set(itemId, 'quarantined')
      } catch (error) {
        outcomes.delete(itemId)
        errors.push(error)
      }
    }
    return errors
  }

  async hydrateRemoteItem(
    item: FetchedItem,
    knownSet: Set<ItemId>,
    tombstoneSet: Set<ItemId> = new Set(),
  ): Promise<HydrateItemResult> {
    const itemId = item.item as ItemId
    // The row's own version: the manifest may be older than the record this fetch read (rule 8)
    const serverVersion = item.version ?? 1
    try {
      if (item.metadata?.deleted === true) {
        return {
          status: 'success',
          itemId,
          isServerDelete: true,
          merged: { itemId, version: serverVersion },
        }
      }

      if (item.snapshot) {
        const binaryResult = await this.hydrateSnapshotBinary(
          itemId,
          item.snapshot,
          serverVersion,
          knownSet,
          tombstoneSet,
        )
        if (binaryResult) {
          return binaryResult
        }
        // Never fall back to a legacy payload: decoded items are uploaded, which would replace the
        // newer snapshot with older content
        return {
          status: 'decryption_failure',
          itemId,
          serverVersion,
          error: new Error('Failed to decrypt snapshot binary'),
        }
      }

      if (!this.deps.decodeLegacyItem) {
        return { status: 'migration_required', itemId }
      }

      const legacyResult = await this.hydrateLegacyItem(
        itemId,
        item,
        serverVersion,
        tombstoneSet,
      )
      if (legacyResult) {
        return legacyResult
      }

      return {
        status: 'decryption_failure',
        itemId,
        serverVersion,
        error: new Error('Item has no snapshot and no legacy payload the app could decode'),
      }
    } catch (error) {
      return {
        status: 'error',
        itemId,
        serverVersion,
        error,
      }
    }
  }

  private async hydrateSnapshotBinary(
    itemId: ItemId,
    snapshot: CryptoResult,
    serverVersion: number,
    knownSet: Set<ItemId>,
    tombstoneSet: Set<ItemId>,
  ): Promise<HydrateItemResult | null> {
    const binary = await this.decryptSnapshotBinary(itemId, snapshot)
    if (binary === 'key_unavailable') return { status: 'key_unavailable', itemId }
    if (!binary) return null

    const hydrationResult = await this.deps.docStore.hydrateAutomergeDocumentBinary(itemId, binary, {
      knownToExist: knownSet.has(itemId),
    })

    const isDeleted = Boolean(hydrationResult?.isDeleted || tombstoneSet.has(itemId))
    if (hydrationResult?.hasLocalChanges) {
      this.deps.snapshotSchedule.markItemDirty(itemId, 0)
      await this.deps.onLocalChangesFound?.(itemId)
    }

    return {
      status: 'success',
      itemId,
      hydratedId: isDeleted ? undefined : itemId,
      deletedId: isDeleted ? itemId : undefined,
      merged: { itemId, version: serverVersion, heads: hydrationResult?.incomingHeads },
    }
  }

  private async hydrateLegacyItem(
    itemId: ItemId,
    item: FetchedItem,
    serverVersion: number,
    tombstoneSet: Set<ItemId>,
  ): Promise<HydrateItemResult | null> {
    const decodeLegacyItem = this.deps.decodeLegacyItem
    if (!decodeLegacyItem) return null
    const decoded = await decodeLegacyItem(
      item,
      {
        ensureKey: kver => this.ensureKey(kver),
        decrypt: payload => this.deps.keys.decryptBytes(payload),
      },
    ).catch(() => null)
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return null
    }

    const snapshot = { ...decoded }
    if (!snapshot.id || typeof snapshot.id !== 'string') {
      snapshot.id = item.item
    }
    const snapshotId = snapshot.id as ItemId
    if (tombstoneSet.has(snapshotId) && snapshot.deleted !== true) {
      await this.deps.indexManager.removeItemIds([snapshotId])
      this.deps.snapshotSchedule.markItemDirty(snapshotId, 0)
      return {
        status: 'success',
        itemId,
        merged: { itemId: snapshotId, version: serverVersion },
      }
    }
    return {
      status: 'success',
      itemId,
      legacySnapshot: snapshot as VaultDoc,
      merged: { itemId: snapshotId, version: serverVersion },
    }
  }

  private async ensureKey(kver: string): Promise<boolean> {
    if (this.deps.keys.hasKey(kver)) return true
    this.deps.onKeyVersionMissing?.(kver)
    return this.deps.keys.waitForKey(kver, KEY_WAIT_TIMEOUT_MS)
  }

  /** Returns null when the snapshot can't be decrypted, and 'key_unavailable' when that may be temporary */
  private async decryptSnapshotBinary(
    itemId: ItemId,
    encryptedAutomergeDoc: CryptoResult,
  ): Promise<Uint8Array | 'key_unavailable' | null> {
    try {
      return await decryptWithKeyResolution(this.deps.keys, encryptedAutomergeDoc, {
        docId: itemId,
        timeoutMs: KEY_WAIT_TIMEOUT_MS,
        onKeyVersionMissing: this.deps.onKeyVersionMissing,
      })
    } catch (error) {
      const classified = classifySyncError(error)
      return classified.isMissingKey || classified.isTransientVault ? 'key_unavailable' : null
    }
  }
}
