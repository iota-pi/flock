import type { ItemId, SyncLogEntry } from '@vault/shared'
import type { KeyProvider } from '../keys/Keyring'
import type { AutomergeDocStore } from './docStore'
import type { AutomergeIndexManager } from './docStore/AutomergeIndexManager'
import type { IncomingChanges } from './IncomingChanges'
import type { ItemSyncState } from './ItemSyncState'
import type { FetchOutcome } from './SnapshotFetcher'
import type { RecoveryManager } from './RecoveryManager'
import type { SyncLogDatabase } from './stores/SyncLogDatabase'
import { decryptWithKeyResolution } from './utils/decryptWithKeyResolution'
import { SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { GAP_HEAL_DELAYS, SYNC_TIMEOUTS } from '../shared/syncConfig'
import {
  isServerCopyQuarantine,
  type ManualRecoveryKind,
} from '../shared/manualRecoveryStore'
import { classifySyncError } from '../utils/errorClassifier'
import { createLogger } from '../utils/logger'

const log = createLogger('ItemReconciler')

/** Attempts at a row that won't decrypt before its item is quarantined and the row is dropped */
export const MAX_PULL_RETRIES = 5

const MISSING_CHANGES_KINDS: ReadonlySet<ManualRecoveryKind> = new Set(['missingChanges'])

/** The wait before the next try, after the given number of tries */
function gapHealDelay(tries: number): number {
  return GAP_HEAL_DELAYS[Math.min(tries - 1, GAP_HEAL_DELAYS.length - 1)]
}

export type ParkReason = 'decryption' | 'missingKey' | 'missingDeps' | 'apply'

/** A log entry that couldn't be applied yet. It keeps the row's ciphertext, so nothing is in the clear. */
export interface ParkedEntry extends Pick<SyncLogEntry, 'seq' | 'itemId' | 'encryptedMessage'> {
  reason: ParkReason
  parkedAt: number
  /** How many times the row has failed to decrypt */
  decryptionFailures: number
}

/** What applying an item's parked rows found */
interface HealOutcome {
  isMissingDeps: boolean
  applyFailed: boolean
  /** Whether any row still can't be decrypted or applied, so it stays parked */
  hasRowsLeft: boolean
  /** The seqs of the rows that can be deleted once the item's doc is stored */
  done: number[]
}

/** What the healer knows of an item it's working on */
interface HealingItem {
  /** When the item started waiting for its parked rows or missing changes, for telling the user after a day */
  waitingSince?: number
  attempts: number
  nextAttemptAt: number
  /**
   * When the item next fetches the server's snapshot, which may hold what it needs. It's 0 for a fetch
   * that was asked for and hasn't been started, rather than one on the backoff. `runDue` moves it on as
   * it starts one, so a 0 found when a fetch ends was asked for since. Undefined while a snapshot can't
   * help (rows parked only for their keys or decryption), until one of its rows decrypts and turns out to
   * lack earlier changes, or won't apply.
   *
   * Kept apart from `nextAttemptAt`: a later row makes the item due at once, but the server's snapshot
   * rarely changes between rows, since the author uploads one only every 15 min to 1 h. So the parked
   * rows are applied again at once, and the snapshot is fetched again only on its own backoff.
   */
  snapshotDueAt?: number
  /** Snapshot fetches since the item started waiting, for that backoff */
  fetches: number
  /**
   * Whether the last fetch left its snapshot unmerged (the response lacked it, the server refused it or
   * merging it failed), so the item waits for another whatever its rows need. This ends when one merges
   * or quarantines the item, or at a manifest sync that finds nothing newer to fetch.
   */
  isUnmerged: boolean
}

export interface ItemReconcilerDeps {
  db: SyncLogDatabase
  keys: KeyProvider
  docStore: Pick<AutomergeDocStore, 'getMissingDeps' | 'flushToStorage'>
  indexManager: Pick<AutomergeIndexManager, 'listTombstoneIds'>
  incoming: Pick<IncomingChanges, 'apply' | 'indexApplied'>
  /** Stores the `pulledAt` S2 records applying a row noted, which has to happen before the row is deleted */
  itemSyncState: Pick<ItemSyncState, 'save'>
  recoveryManager: Pick<
    RecoveryManager,
    'quarantine' | 'reportDecryptionFailure' | 'resolveQuarantines' | 'listRecoveryItems'
  >
  /**
   * Fetches items' snapshots and merges them into their docs, yielding what came of each batch of them
   * once it's stored. Throws if a request fails as a whole.
   */
  fetchSnapshots: (itemIds: ItemId[], signal?: AbortSignal) => AsyncIterable<ReadonlyMap<ItemId, FetchOutcome>>
  /** Asks for a poll, which runs whatever is due */
  onWorkDue: () => void
  onKeyVersionMissing: (kver: string) => void
  /** Called when whether anything waits to be healed changes */
  onHealingChange: (isHealing: boolean) => void
}

export interface ReconcileOptions {
  /** Fetches the item's snapshot at the next run, rather than only applying its parked rows */
  fetch: boolean
}

/**
 * The only part of the engine that fetches snapshots. A manifest sync hands it what this device lacks
 * (`fetchMissing`), and it owns the items that need more than that until they're up to date: those with
 * parked entries or missing dependencies, those whose fetch failed, and those another part of the engine
 * (or the user) asks it to fetch. If the server doesn't have an item's dependencies yet, some device's
 * doc still holds them, so it keeps trying. Work runs in the poll, under its backoff.
 */
export class ItemReconciler {
  private readonly items = new Map<ItemId, HealingItem>()
  /** Set by a keyring update: the quarantined server copies are fetched at the next run */
  private isQuarantineRetryDue = false
  /** The items in the last manifest, or undefined before this session's first */
  private serverItemIds: ReadonlySet<ItemId> | undefined

  constructor(private readonly deps: ItemReconcilerDeps) {}

  /**
   * Picks up the items that parked entries were left for. It reports whether there are any either way,
   * which gives a starting session its first status (`SyncStatusManager`).
   */
  async load(): Promise<void> {
    const parked = await this.deps.db.getAll<ParkedEntry>(SYNC_LOG_STORES.parked)
    for (const entry of parked) {
      const item = this.track(entry.itemId)
      item.waitingSince = Math.min(item.waitingSince ?? entry.parkedAt, entry.parkedAt)
      if (entry.reason === 'missingDeps' || entry.reason === 'apply') {
        item.snapshotDueAt = 0
      }
    }
    this.reportHealing()
  }

  private track(itemId: ItemId): HealingItem {
    let item = this.items.get(itemId)
    if (!item) {
      item = { attempts: 0, nextAttemptAt: 0, fetches: 0, isUnmerged: false }
      this.items.set(itemId, item)
    }
    return item
  }

  private reportHealing(): void {
    this.deps.onHealingChange(this.items.size > 0)
  }

  /** Keeps an entry that couldn't be applied, across reloads, and schedules its item */
  async park(entry: SyncLogEntry, reason: ParkReason): Promise<void> {
    const parked: ParkedEntry = {
      seq: entry.seq,
      itemId: entry.itemId,
      encryptedMessage: entry.encryptedMessage,
      reason,
      parkedAt: Date.now(),
      decryptionFailures: reason === 'decryption' ? 1 : 0,
    }
    await this.deps.db.put(SYNC_LOG_STORES.parked, parked)
    const item = this.track(entry.itemId)
    item.waitingSince ??= parked.parkedAt
    if (reason === 'missingDeps' || reason === 'apply') {
      // The first such row fetches the snapshot at once. Later ones wait for its backoff.
      item.snapshotDueAt ??= 0
      item.nextAttemptAt = 0
    }
    this.reportHealing()
  }

  /**
   * Brings an item up to date at the next poll: applies its parked rows, and with `fetch` fetches its
   * snapshot first, whatever that fetch's backoff (an indexed item with no local data, a quarantined
   * item the user retries).
   */
  reconcile(itemId: ItemId, { fetch }: ReconcileOptions): void {
    this.schedule(itemId, fetch)
    this.deps.onWorkDue()
  }

  /**
   * Fetches the item's snapshot at the next poll, whenever that is, because the server refused an upload
   * over it. Two devices editing one item is enough for that, so it shows as healing only if that fetch
   * leaves something to heal.
   */
  fetchAtNextPoll(itemId: ItemId): void {
    this.makeDue(itemId, true)
  }

  private schedule(itemId: ItemId, fetch: boolean): void {
    this.makeDue(itemId, fetch)
    this.reportHealing()
  }

  private makeDue(itemId: ItemId, fetch: boolean): void {
    const item = this.track(itemId)
    item.nextAttemptAt = 0
    if (fetch) item.snapshotDueAt = 0
  }

  /** A later entry for the item may be what it was waiting for. Its parked rows are applied again without a fetch. */
  onLogEntry(itemId: ItemId): void {
    const item = this.items.get(itemId)
    if (item) item.nextAttemptAt = 0
  }

  /**
   * Fetches the snapshots a manifest shows this device lacks (`missingIds`), whatever their backoff, and
   * resolves once they're merged and stored. Returns whether every one merged. Only those that didn't are
   * tracked from then on, so a large download never shows as healing. Throws if a request fails as a
   * whole, and the next sync then finds only what's still missing.
   *
   * It doesn't stand in for a fetch that was asked for (`reconcile`), which `runDue` still makes. Catch-up
   * syncs before it reads the log, and only a merge after the item's rows shows whether the snapshot
   * lacks any of them, so that this device uploads one that has them.
   *
   * Every item's parked rows are due again after it. An item whose own fetch had failed and isn't missing
   * has nothing left to fetch: it has merged, it's quarantined, or the server doesn't have it.
   */
  async fetchMissing(serverItemIds: ItemId[], missingIds: ItemId[], signal?: AbortSignal): Promise<boolean> {
    this.serverItemIds = new Set(serverItemIds)
    const missing = new Set(missingIds)
    for (const [itemId, item] of this.items) {
      item.isUnmerged &&= missing.has(itemId)
    }
    const hasMergedAll = await this.fetch(missingIds, signal)
    this.markAllDue(false)
    return hasMergedAll
  }

  /** Fetches the items' snapshots, recording each batch as it's stored. Returns whether they all merged. */
  private async fetch(itemIds: ItemId[], signal?: AbortSignal): Promise<boolean> {
    if (itemIds.length === 0) return true
    let hasMergedAll = true
    for await (const outcomes of this.deps.fetchSnapshots(itemIds, signal)) {
      for (const [itemId, outcome] of outcomes) {
        hasMergedAll &&= outcome === 'merged'
        this.recordFetch(itemId, outcome)
      }
    }
    return hasMergedAll
  }

  private recordFetch(itemId: ItemId, outcome: FetchOutcome): void {
    // An item the last manifest lacks has no snapshot to wait for. One uploaded since is fetched by the
    // next manifest sync, as any new item is.
    const isUnmerged = outcome === 'unmerged' && (this.serverItemIds?.has(itemId) ?? true)
    const item = isUnmerged ? this.track(itemId) : this.items.get(itemId)
    if (!item) return
    item.isUnmerged = isUnmerged
    item.nextAttemptAt = 0
    // The fetch that was asked for is still to come
    if (item.snapshotDueAt === 0) return
    if (isUnmerged || item.snapshotDueAt !== undefined) {
      item.fetches += 1
      item.snapshotDueAt = Date.now() + gapHealDelay(item.fetches)
    }
  }

  /**
   * A new key may open a parked row, or a snapshot that couldn't be read before, including one an item
   * was quarantined for. Those items are fetched at the next run rather than waiting for the server to
   * have a newer version.
   */
  onKeyringUpdated(): void {
    this.isQuarantineRetryDue = true
    this.markAllDue(true)
    this.deps.onWorkDue()
  }

  private markAllDue(refetchSnapshots: boolean): void {
    for (const item of this.items.values()) {
      item.nextAttemptAt = 0
      if (refetchSnapshots && item.snapshotDueAt !== undefined) item.snapshotDueAt = 0
    }
  }

  /** Makes the items quarantined for their server copy due for a fetch, once a keyring update asked */
  private async scheduleQuarantineRetry(): Promise<void> {
    if (!this.isQuarantineRetryDue) return
    const entries = await this.deps.recoveryManager.listRecoveryItems()
    this.isQuarantineRetryDue = false
    for (const entry of entries) {
      if (isServerCopyQuarantine(entry)) this.schedule(entry.itemId, true)
    }
  }

  /**
   * Works on every item that's due. Throws if storage fails, leaving the rest for the next poll, with
   * every row whose doc wasn't stored still parked.
   */
  async runDue(signal?: AbortSignal): Promise<void> {
    await this.scheduleQuarantineRetry()
    const listDue = (key: 'nextAttemptAt' | 'snapshotDueAt') => (
      Array.from(this.items.entries()).filter(([, item]) => (item[key] ?? Infinity) <= Date.now())
    )
    await this.fetchDue(listDue('snapshotDueAt'), signal)
    const due = listDue('nextAttemptAt')
    if (due.length === 0) return

    const parked = await this.readParkedByItem()
    const tombstones = new Set(await this.deps.indexManager.listTombstoneIds())
    const healed: Array<[ItemId, HealingItem, HealOutcome]> = []
    for (const [itemId, item] of due) {
      const entries = parked.get(itemId) ?? []
      if (tombstones.has(itemId)) {
        await this.dropDeleted(itemId, entries)
        continue
      }
      healed.push([itemId, item, await this.healItem(itemId, entries)])
    }
    await this.deleteHealedRows(healed.map(([itemId, , outcome]) => [itemId, outcome.done]))
    // An item whose first rows were parked reaches the index here
    await this.deps.incoming.indexApplied()

    for (const [itemId, item, outcome] of healed) {
      await this.finishItem(itemId, item, outcome)
    }
    this.reportHealing()
  }

  /** Fetches the snapshots that are due. A failed request throws, so the poll fails (rule 4). */
  private async fetchDue(due: Array<[ItemId, HealingItem]>, signal?: AbortSignal): Promise<void> {
    const startedAt = Date.now()
    for (const [, item] of due) item.snapshotDueAt = startedAt
    try {
      await this.fetch(due.map(([itemId]) => itemId), signal)
    } catch (error) {
      // Those it didn't get to are still asked for, so a manifest sync first doesn't stand in for them
      for (const [, item] of due) {
        if (item.snapshotDueAt === startedAt) item.snapshotDueAt = 0
      }
      throw error
    }
  }

  /** Reads the parked rows once, grouped by item and in seq order */
  private async readParkedByItem(): Promise<Map<ItemId, ParkedEntry[]>> {
    const byItem = new Map<ItemId, ParkedEntry[]>()
    for (const entry of await this.deps.db.getAll<ParkedEntry>(SYNC_LOG_STORES.parked)) {
      const entries = byItem.get(entry.itemId)
      if (entries) {
        entries.push(entry)
      } else {
        byItem.set(entry.itemId, [entry])
      }
    }
    for (const entries of byItem.values()) {
      entries.sort((a, b) => a.seq - b.seq)
    }
    return byItem
  }

  /**
   * A deleted item needs none of its parked rows, since deletes are terminal, and what they depend
   * on may never come (say, its create row expired and the server's tombstone has no snapshot)
   */
  private async dropDeleted(itemId: ItemId, entries: ParkedEntry[]): Promise<void> {
    if (entries.length > 0) {
      await this.deps.db.delete(SYNC_LOG_STORES.parked, ...entries.map(entry => entry.seq))
    }
    this.items.delete(itemId)
    await this.deps.recoveryManager.resolveQuarantines([itemId], MISSING_CHANGES_KINDS)
  }

  /**
   * Deletes the rows that healed their items, once their docs and `pulledAt` records are stored.
   * Applying a row changes the doc only in memory, and the cursor has moved past the row, so deleting
   * it first would leave a crash before the doc is stored with neither the row nor its change,
   * or with the change but no S2 record of it. If either save fails, the rows stay parked and are
   * applied again (a no-op) at the next run.
   */
  private async deleteHealedRows(healed: Array<[ItemId, number[]]>): Promise<void> {
    const withRows = healed.filter(([, seqs]) => seqs.length > 0)
    if (withRows.length === 0) return
    await this.deps.docStore.flushToStorage(withRows.map(([itemId]) => itemId))
    await this.deps.itemSyncState.save()
    await this.deps.db.delete(SYNC_LOG_STORES.parked, ...withRows.flatMap(([, seqs]) => seqs))
  }

  /** Applies an item's parked rows, returning the applied ones to delete once nothing is missing */
  private async healItem(itemId: ItemId, entries: ParkedEntry[]): Promise<HealOutcome> {
    const applied: number[] = []
    let isMissingDeps = false
    let applyFailed = false
    let hasRowsLeft = false

    for (const entry of entries) {
      const bytes = await this.decrypt(entry)
      if (bytes === 'dropped') continue
      if (bytes === 'parked') {
        hasRowsLeft = true
        continue
      }
      try {
        if (await this.deps.incoming.apply(itemId, bytes)) {
          applied.push(entry.seq)
        } else {
          isMissingDeps = true
        }
      } catch (error) {
        log.warn(`Couldn't apply parked row ${entry.seq} to ${itemId}`, error)
        applyFailed = true
        hasRowsLeft = true
      }
    }

    if ((await this.deps.docStore.getMissingDeps(itemId)).length > 0) {
      isMissingDeps = true
    }

    // Kept until nothing is missing: applying a row again changes nothing, and the doc's own queue of
    // changes with missing dependencies may not reach storage
    return { isMissingDeps, applyFailed, hasRowsLeft, done: isMissingDeps ? [] : applied }
  }

  /** Stops tracking a healed item, or schedules its next attempt and tells the user after a day */
  private async finishItem(
    itemId: ItemId,
    item: HealingItem,
    { isMissingDeps, applyFailed, hasRowsLeft }: HealOutcome,
  ): Promise<void> {
    if (!isMissingDeps && !hasRowsLeft && !item.isUnmerged) {
      // A fetch asked for since this run's fetches (the user's retry, say) is still to come
      if (item.snapshotDueAt !== 0) this.items.delete(itemId)
      await this.deps.recoveryManager.resolveQuarantines([itemId], MISSING_CHANGES_KINDS)
      return
    }

    const now = Date.now()
    const waitingSince = item.waitingSince ?? now
    // An item waiting only for a fetch to work doesn't count towards the day
    item.waitingSince = isMissingDeps || hasRowsLeft ? waitingSince : undefined
    item.attempts += 1
    item.nextAttemptAt = now + gapHealDelay(item.attempts)
    if ((isMissingDeps || applyFailed) && item.snapshotDueAt === undefined) {
      // Rows parked only for their keys turn out to need more once they decrypt. The next poll fetches the
      // snapshot, which may heal the item or show that it's deleted, before the user is told anything.
      item.snapshotDueAt = 0
      return
    }
    // A row that won't apply (say, to a doc in storage that won't load) is kept like a missing dependency,
    // since nothing is reset without the user, and gets the same day before the user is told
    if ((isMissingDeps || applyFailed) && now - waitingSince >= SYNC_TIMEOUTS.missingChangesQuarantine) {
      const code = applyFailed ? 'changesWontApply' : 'waitingForChanges'
      await this.deps.recoveryManager.quarantine(itemId, 'missingChanges', { code })
    }
  }

  /** Decrypts a parked row, which stays parked when it can't be yet, and is dropped once it never will be */
  private async decrypt(entry: ParkedEntry): Promise<Uint8Array | 'parked' | 'dropped'> {
    try {
      return await decryptWithKeyResolution(this.deps.keys, entry.encryptedMessage, {
        docId: entry.itemId,
        skipWait: true,
      })
    } catch (error) {
      const classified = classifySyncError(error)
      if (classified.isMissingKey || classified.isTransientVault) {
        if (classified.isMissingKey && classified.kver) this.deps.onKeyVersionMissing(classified.kver)
        return 'parked'
      }
      return await this.recordDecryptionFailure(entry, error)
    }
  }

  private async recordDecryptionFailure(entry: ParkedEntry, error: unknown): Promise<'parked' | 'dropped'> {
    const decryptionFailures = entry.decryptionFailures + 1
    if (decryptionFailures < MAX_PULL_RETRIES) {
      await this.deps.db.put(SYNC_LOG_STORES.parked, { ...entry, decryptionFailures })
      return 'parked'
    }
    // Recorded first: if that fails, the row stays parked and the next run reports it again
    await this.deps.recoveryManager.reportDecryptionFailure(entry.itemId, 'pullDecryption', error)
    await this.deps.db.delete(SYNC_LOG_STORES.parked, entry.seq)
    return 'dropped'
  }
}
