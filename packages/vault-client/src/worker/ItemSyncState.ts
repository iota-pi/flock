import * as Automerge from '@automerge/automerge/slim'
import { debounce } from 'lodash-es'
import type { ItemId } from '@vault/shared'
import type { SyncLogDatabase } from './stores/SyncLogDatabase'
import {
  createTick,
  readItemSyncRecords,
  renewPendingMark,
  updateItemSyncRecords,
  type ItemSyncRecord,
  type PendingBlockReason,
  type PendingMark,
} from './stores/itemSyncRecords'
import type { SyncSessionState } from './SyncSessionState'
import { areHeadsEqual, frontierOf } from './utils/automerge'
import { SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { AsyncMutex } from '../utils/AsyncMutex'
import { fireAndForget } from '../utils/fireAndForget'
import { createLogger } from '../utils/logger'

const log = createLogger('ItemSyncState')

/**
 * A field of an item's sync record, which a save writes only if this tab changed it. The pending and
 * awaiting marks aren't: they're written at once (`markPending`, `resetBaseVersion`, `awaitSnapshots`),
 * and a save clears only the awaiting marks it's given (`recordMerged`, `stopAwaitingSnapshots`,
 * `replaceServerSnapshot`).
 */
type ItemSyncField = Exclude<keyof ItemSyncRecord, 'itemId' | 'pending' | 'awaitingSnapshot'>

type ItemState = Omit<ItemSyncRecord, 'itemId'>

export interface ItemSyncStateDeps {
  db: Pick<SyncLogDatabase, 'getAll' | 'update'>
  session: Pick<SyncSessionState, 'isShutdown'>
  now?: () => number
}

/** A server snapshot (or its deletion) that the item's stored doc holds, having merged it or had it already */
export interface MergedSnapshot {
  itemId: ItemId
  /** The snapshot's server version */
  version: number
  /** The snapshot's heads, when known */
  heads?: string[]
  /** The item's loaded doc, to compare `heads` with its server heads in */
  doc?: Automerge.Doc<unknown>
  /** Whether the snapshot holds every change this device pulled (S2) */
  isPullConfirmed?: boolean
}

/**
 * What this device knows of each item's copy on the server, kept in each item's sync record: its
 * server heads, its base version, whether it owes the server a snapshot (`dirty`), when it
 * first pulled changes no snapshot has confirmed (`pulledAt`), whether its snapshot waits for the
 * server's to merge first (`awaitingSnapshot`), and whether it may have changes the server lacks (its pending mark, which
 * `ChangeOutbox` pushes). It also holds the session's queue of items owing a snapshot, with a tick
 * for each, which the stored `dirty` flag follows (`markDirty`, `clearDirty`). `SnapshotSchedule`
 * decides only when their uploads are due.
 *
 * Only the account's active tab runs an engine, but a tab that was frozen when another took over can
 * still save after the new session loaded, before it learns it was displaced (see "One active tab" in
 * docs/sync-design.md). So this session's changes are tracked per item and per field, and a save
 * writes only the fields this session changed, in one transaction, keeping the stored values of the
 * rest. Base versions only rise (sync rule 8), in memory and against the stored value on save, until
 * `resetBaseVersion` forgets one.
 *
 * Pending marks are written through rather than saved: an edit resolves only once its mark is stored,
 * and a mark clears only if the stored one still has the tick the push read. Either compares against
 * the stored record in its own transaction. A mark a frozen session writes after this one loaded is
 * stored but not known here, so the next session pushes it.
 */
export class ItemSyncState {
  private items = new Map<ItemId, ItemState>()
  /** The fields of each item this tab changed and hasn't saved yet */
  private readonly unsaved = new Map<ItemId, Set<ItemSyncField>>()
  /** The fields a save in flight is writing, which count as unsaved until it commits */
  private saving = new Map<ItemId, Set<ItemSyncField>>()
  /**
   * The items queued for a snapshot, each with the tick of its latest marking. It's kept for the
   * session only, apart from the records, so loads and saves never touch it: the stored `dirty` flag
   * carries the queue across sessions (`queueFlagged`).
   */
  private readonly dirtyTicks = new Map<ItemId, number>()
  private lastDirtyTick = 0
  /**
   * The newest snapshot version the server is known to have of an item that this device couldn't merge
   * (`noteServerVersion`). Kept for the session only: after a restart the server refuses an upload again.
   */
  private readonly unmergedVersions = new Map<ItemId, number>()
  /** The newest version of each item's snapshot found not to decrypt, which an upload may replace */
  private readonly undecryptableVersions = new Map<ItemId, number>()
  /** Items whose server snapshot the user chose to replace while its version wasn't known */
  private readonly replacingUnknown = new Set<ItemId>()
  private stopped = false

  private readonly saveMutex = new AsyncMutex()

  // Bounded by maxWait, so steady editing still saves. The startup audit needs a saved dirty flag to
  // re-queue an edit whose snapshot never went up.
  private readonly saveDebounced = debounce(
    () => fireAndForget(this.persist(), 'ItemSyncState:persist'),
    SYNC_TIMEOUTS.itemSyncSave,
    { maxWait: SYNC_TIMEOUTS.itemSyncSaveMaxWait },
  )

  constructor(private readonly deps: ItemSyncStateDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private readonly isAlive = () => !this.stopped && !this.deps.session.isShutdown

  /**
   * Loads the stored records. It runs once, at start, before anything changes them, so there's
   * nothing of this session's to keep. Returns the items the records flag that aren't queued yet, for
   * the startup audit (`queueFlagged`).
   */
  async load(): Promise<ItemId[]> {
    if (!this.isAlive()) return []
    this.assertUnchanged()
    const records = await readItemSyncRecords(this.deps.db)
    // A session that stopped meanwhile has nothing to load into
    if (!this.isAlive()) return []
    // A mark set during the read would be lost, so this fails rather than drop it
    this.assertUnchanged()

    const loaded = new Map<ItemId, ItemState>()
    for (const { itemId, ...state } of records) {
      loaded.set(itemId, state)
    }
    this.items = loaded
    return this.listFlagged().filter(itemId => !this.dirtyTicks.has(itemId))
  }

  /**
   * The records load at start (`SyncWorkerContext.loadItemRecords`), before the API answers, so nothing can
   * have changed them or marked an item pending yet. A pending mark isn't saved with the rest, so
   * `unsaved` doesn't show it.
   */
  private assertUnchanged(): void {
    if (this.unsaved.size > 0 || this.saving.size > 0 || this.hasPendingMarks()) {
      throw new Error('Item sync records must load before anything changes them')
    }
  }

  private hasPendingMarks(): boolean {
    for (const { pending } of this.items.values()) {
      if (pending) return true
    }
    return false
  }

  private entry(itemId: ItemId): ItemState {
    let entry = this.items.get(itemId)
    if (!entry) {
      entry = {}
      this.items.set(itemId, entry)
    }
    return entry
  }

  private markUnsaved(itemId: ItemId, field: ItemSyncField): void {
    let fields = this.unsaved.get(itemId)
    if (!fields) {
      fields = new Set()
      this.unsaved.set(itemId, fields)
    }
    fields.add(field)
    this.saveDebounced()
  }

  private isUnsaved(itemId: ItemId, field: ItemSyncField): boolean {
    return this.unsaved.get(itemId)?.has(field) ?? false
  }

  /** Whether this tab changed the item's field and hasn't saved it yet, such as after a failed save */
  hasUnsaved(itemId: ItemId, field: ItemSyncField): boolean {
    return this.isUnsaved(itemId, field) || (this.saving.get(itemId)?.has(field) ?? false)
  }

  /** The item's server heads, empty when none are known */
  getServerHeads(itemId: ItemId): string[] {
    return this.items.get(itemId)?.serverHeads ?? []
  }

  hasServerHeads(itemId: ItemId): boolean {
    return this.items.get(itemId)?.serverHeads !== undefined
  }

  /** Records heads whose every ancestor is on the server */
  setServerHeads(itemId: ItemId, heads: string[]): void {
    if (this.stopped) return
    const entry = this.entry(itemId)
    if (areHeadsEqual(entry.serverHeads, heads)) return
    entry.serverHeads = heads
    this.markUnsaved(itemId, 'serverHeads')
  }

  /**
   * Records that the server has everything up to `heads` (a snapshot's), without moving the item's
   * server heads back: they become the frontier of both sets in `doc`, which must hold both. Every
   * ancestor of either set is on the server, so the same goes for their frontier. Without a loaded doc
   * to compare them in, existing heads stay, which can only claim less.
   */
  private advanceServerHeads(itemId: ItemId, heads: string[], doc: Automerge.Doc<unknown> | undefined): void {
    if (!this.hasServerHeads(itemId)) {
      this.setServerHeads(itemId, heads)
    } else if (doc) {
      this.setServerHeads(itemId, frontierOf(doc, [...this.getServerHeads(itemId), ...heads]))
    }
  }

  /** The server version of the latest snapshot this device uploaded or merged, 0 when there's none */
  getBaseVersion(itemId: ItemId): number {
    return this.items.get(itemId)?.baseVersion ?? 0
  }

  /**
   * The server version a live upload may replace, which it sends for the server to check: the one this
   * device has merged, or a newer one that no device could read. 0 when there's neither.
   */
  getReplaceableVersion(itemId: ItemId): number {
    return Math.max(this.getBaseVersion(itemId), this.undecryptableVersions.get(itemId) ?? 0)
  }

  /** Lets the item's uploads replace this version of the server's snapshot, which won't decrypt, but no newer one */
  allowReplacing(itemId: ItemId, version: number): void {
    if (this.stopped) return
    this.undecryptableVersions.set(itemId, Math.max(version, this.undecryptableVersions.get(itemId) ?? 0))
  }

  /**
   * Records that the server has a snapshot this device hasn't merged, so that the item's uploads are held
   * until it has (`isHeld`). Returns whether they are. They aren't if the user chose to replace the
   * server's snapshot before its version was known: this is that version.
   */
  noteServerVersion(itemId: ItemId, version: number): boolean {
    if (this.stopped) return false
    if (this.replacingUnknown.has(itemId)) {
      this.raiseBaseVersion(itemId, version)
    } else {
      this.unmergedVersions.set(itemId, Math.max(version, this.unmergedVersions.get(itemId) ?? 0))
    }
    return this.isBehindServer(itemId)
  }

  private isBehindServer(itemId: ItemId): boolean {
    return (this.unmergedVersions.get(itemId) ?? 0) > this.getReplaceableVersion(itemId)
  }

  /**
   * Whether the item's snapshot mustn't go up yet, as the local doc may lack what the server's holds: it
   * awaits that one (`isAwaitingSnapshot`), or the server is known to have a newer one than this device
   * has merged. The item stays dirty, and its log pushes carry on.
   */
  isHeld(itemId: ItemId): boolean {
    return this.isAwaitingSnapshot(itemId) || this.isBehindServer(itemId)
  }

  /** Raises the item's base version, which goes down only in `resetBaseVersion` (sync rule 8) */
  raiseBaseVersion(itemId: ItemId, version: number): void {
    if (this.stopped || version <= this.getBaseVersion(itemId)) return
    this.entry(itemId).baseVersion = version
    this.replacingUnknown.delete(itemId)
    this.markUnsaved(itemId, 'baseVersion')
  }

  /**
   * Records snapshots as merged: their heads are on the server, they raise the items' base versions,
   * the items no longer wait for them, and they may confirm pulled changes. One transaction writes it
   * all, after the docs are in storage (rule 1). A failure is logged: the items then go on waiting,
   * and the next save writes the rest.
   */
  async recordMerged(merged: MergedSnapshot[]): Promise<void> {
    if (this.stopped) return
    for (const { itemId, version, heads, doc, isPullConfirmed } of merged) {
      if (heads) {
        try {
          this.advanceServerHeads(itemId, heads, doc)
        } catch (error) {
          // The old heads only claim less, so this mustn't keep the rest from being recorded
          log.warn(`Couldn't record the server heads of ${itemId}`, error)
        }
      }
      this.raiseBaseVersion(itemId, version)
      if (isPullConfirmed) this.forgetPulledChange(itemId)
    }
    await this.persist(this.awaitingTicks(merged.map(({ itemId }) => itemId)))
  }

  /**
   * Forgets the item's base version, because its local copy is about to be replaced and may no longer
   * hold that snapshot, and marks the item as awaiting the server's in the same write. Manifest sync
   * then fetches it again, in a later session too, until one has merged, and until then this device
   * uploads no snapshot of the item (`isAwaitingSnapshot`). Throws if it can't be stored.
   */
  async resetBaseVersion(itemId: ItemId): Promise<void> {
    // Not during a save, which could write back the version it read before this
    await this.saveMutex.runExclusive(async () => {
      const awaitingSnapshot = createTick()
      await updateItemSyncRecords(this.deps.db, [itemId], ({ baseVersion: _, ...rest }) => ({ ...rest, awaitingSnapshot }))
      if (this.stopped) return
      const entry = this.entry(itemId)
      delete entry.baseVersion
      entry.awaitingSnapshot = awaitingSnapshot
      this.undecryptableVersions.delete(itemId)
      this.replacingUnknown.delete(itemId)
    })
  }

  /**
   * Marks items as awaiting the server's snapshot, after a manifest sync found one it couldn't merge.
   * Their local copies stay, so unlike `resetBaseVersion` it keeps their base versions. Throws if it
   * can't be stored, but the marks then stay in memory, so this session still holds the uploads.
   */
  async awaitSnapshots(itemIds: ItemId[]): Promise<void> {
    if (itemIds.length === 0 || this.stopped) return
    const awaitingSnapshot = createTick()
    for (const itemId of itemIds) {
      this.entry(itemId).awaitingSnapshot = awaitingSnapshot
    }
    await updateItemSyncRecords(this.deps.db, itemIds, record => ({ ...record, awaitingSnapshot }))
  }

  /**
   * Whether the local doc may lack what only the server's snapshot holds, such as a change
   * whose log row is gone. The builder holds the item's snapshot (`isHeld`) until the server's has merged,
   * a manifest shows that it has none, or the user chooses to replace it.
   */
  isAwaitingSnapshot(itemId: ItemId): boolean {
    return this.items.get(itemId)?.awaitingSnapshot !== undefined
  }

  /** The items whose snapshots wait for the server's */
  listAwaitingSnapshot(): ItemId[] {
    return Array.from(this.items.keys()).filter(itemId => this.isAwaitingSnapshot(itemId))
  }

  /**
   * Clears the items' awaiting marks, once the server turns out to have no snapshot of them
   * (`recordMerged` clears them when one has merged). If the write fails, the items go on waiting, and
   * the next manifest sync tries again. One still dirty goes up with the next upload: hydration makes
   * that due soon if the doc holds more than the snapshot, and a manifest sync makes it due in its own poll.
   */
  async stopAwaitingSnapshots(itemIds: ItemId[]): Promise<void> {
    const ticks = this.awaitingTicks(itemIds)
    if (ticks.size > 0) await this.persist(ticks)
  }

  /**
   * Marks the item dirty and stops it waiting for the server's snapshot, because the user chose to replace
   * that one with this device's. The version the user gave up on, `failedVersion` or a newer one this
   * session knows of, then counts as merged, so that the server lets the upload replace it. One
   * transaction writes it all, so a crash can't end the wait with no upload owed, or with one the server
   * would refuse. Throws if it can't be stored, and the item then goes on waiting.
   *
   * If no version newer than the one merged is known, the first this session learns of counts as merged.
   */
  async replaceServerSnapshot(itemId: ItemId, failedVersion = 0): Promise<void> {
    if (this.stopped) throw new Error('Item sync state is shut down')
    const previous = this.items.get(itemId)?.baseVersion
    const replaced = Math.max(failedVersion, this.unmergedVersions.get(itemId) ?? 0)
    const isUnknown = replaced <= (previous ?? 0)
    this.raiseBaseVersion(itemId, replaced)
    this.markDirty(itemId)
    try {
      await this.save(this.awaitingTicks([itemId]))
    } catch (error) {
      // Or the item's upload could replace the snapshot after all. Nothing newer has been merged since.
      const entry = this.items.get(itemId)
      if (entry && replaced > (previous ?? 0) && entry.baseVersion === replaced) {
        if (previous === undefined) delete entry.baseVersion
        else entry.baseVersion = previous
      }
      throw error
    }
    if (isUnknown) this.replacingUnknown.add(itemId)
  }

  /** The ticks of the items' awaiting marks, for those that have one */
  private awaitingTicks(itemIds: ItemId[]): Map<ItemId, number> {
    const ticks = new Map<ItemId, number>()
    for (const itemId of itemIds) {
      const tick = this.items.get(itemId)?.awaitingSnapshot
      if (tick !== undefined) ticks.set(itemId, tick)
    }
    return ticks
  }

  /** Every item's base version that's known */
  listBaseVersions(): Map<ItemId, number> {
    const versions = new Map<ItemId, number>()
    for (const [itemId, { baseVersion }] of this.items) {
      if (baseVersion !== undefined) versions.set(itemId, baseVersion)
    }
    return versions
  }

  /**
   * Queues the item for a snapshot and sets its dirty flag: as the session records the acknowledgement of a push (in the same save as the item's server heads), and when sync finds
   * the server lacks what the item holds. Each marking moves the item's tick, so an edit made while an
   * upload is in flight keeps it dirty.
   */
  markDirty(itemId: ItemId): void {
    if (this.stopped) return
    this.queue(itemId)
    this.writeDirtyFlag(itemId, true)
  }

  /**
   * Takes the item out of the queue and clears its flag, if it's queued and, given a tick, that tick
   * hasn't moved since. Returns whether it did. An upload clears them, as does an oversized or failed
   * item's quarantine, or a manifest delete.
   */
  clearDirty(itemId: ItemId, tick?: number): boolean {
    const current = this.dirtyTicks.get(itemId)
    if (current === undefined || (tick !== undefined && current !== tick)) return false
    this.dirtyTicks.delete(itemId)
    this.writeDirtyFlag(itemId, false)
    return true
  }

  private queue(itemId: ItemId): void {
    this.lastDirtyTick += 1
    this.dirtyTicks.set(itemId, this.lastDirtyTick)
  }

  /** Written every time, since this session's copy may be stale */
  private writeDirtyFlag(itemId: ItemId, dirty: boolean): void {
    if (this.stopped) return
    const entry = this.entry(itemId)
    if (dirty) {
      entry.dirty = true
    } else {
      delete entry.dirty
    }
    this.markUnsaved(itemId, 'dirty')
  }

  /**
   * The startup audit, once the records have loaded: queues each of the items that its record flags
   * and isn't queued already. Returns how many it queued.
   */
  queueFlagged(itemIds: Iterable<ItemId>): number {
    if (this.stopped) return 0
    let count = 0
    for (const itemId of itemIds) {
      if (!this.items.get(itemId)?.dirty || this.dirtyTicks.has(itemId)) continue
      this.queue(itemId)
      count += 1
    }
    return count
  }

  /** The tick of the item's latest marking, or undefined if it isn't queued */
  getDirtyTick(itemId: ItemId): number | undefined {
    return this.dirtyTicks.get(itemId)
  }

  /** Whether the item is queued for a snapshot this session */
  isDirty(itemId: ItemId): boolean {
    return this.dirtyTicks.has(itemId)
  }

  get dirtyCount(): number {
    return this.dirtyTicks.size
  }

  /** The items queued for a snapshot, in the order they were first queued */
  listDirty(): ItemId[] {
    return Array.from(this.dirtyTicks.keys())
  }

  /** Items whose records say they owe the server a snapshot (flagged dirty) */
  listFlagged(): ItemId[] {
    return Array.from(this.items)
      .filter(([, { dirty }]) => dirty)
      .map(([itemId]) => itemId)
  }

  /**
   * Snapshot coverage keeps each server snapshot a superset of every one it replaced, and every change
   * in some snapshot. The server refuses an upload that would replace a snapshot this device hasn't
   * merged, but not one from a build that doesn't say what it has merged, so the client has two rules:
   *
   * - **S1, log before snapshot:** this check lets a snapshot be built only when everything in it is
   *   already in the log.
   * - **S2, backstop at manifest sync:** a device holding changes newer than the server's snapshot
   *   uploads them if nobody else does. `ManifestSyncManager` runs the check, with the unconfirmed
   *   pulls kept here.
   *
   * S1 is synchronous, so that `SnapshotBuilder` can run it in the same section as `Automerge.save`.
   */
  isCovered(itemId: ItemId, doc: Automerge.Doc<unknown>): boolean {
    const serverHeads = this.getServerHeads(itemId)
    if (areHeadsEqual(Automerge.getHeads(doc), serverHeads)) return true
    const since = Automerge.hasHeads(doc, serverHeads) ? serverHeads : []
    return Automerge.getChangesSince(doc, since).length === 0
  }

  /**
   * S2. Starts the day an item's author has to upload a snapshot of pulled changes, keeping the time
   * an item first had them. It's set in memory as the changes are applied, so every save from then on
   * stores it, including the one the log cursor waits for before it moves past their row.
   */
  recordPulledChange(itemId: ItemId): void {
    if (this.stopped) return
    const entry = this.entry(itemId)
    if (entry.pulledAt !== undefined) return
    entry.pulledAt = this.now()
    this.markUnsaved(itemId, 'pulledAt')
  }

  /** Items with pulled changes no snapshot has confirmed, with when each first had them */
  listUnconfirmedPulls(): Map<ItemId, number> {
    const pulls = new Map<ItemId, number>()
    for (const [itemId, { pulledAt }] of this.items) {
      if (pulledAt !== undefined) pulls.set(itemId, pulledAt)
    }
    return pulls
  }

  /** S2. A snapshot's heads now contain these items' docs, or they're deleted. Throws if it can't save. */
  async confirmPulledChanges(itemIds: ItemId[]): Promise<void> {
    if (itemIds.length === 0 || this.stopped) return
    for (const itemId of itemIds) {
      this.forgetPulledChange(itemId)
    }
    await this.save()
  }

  private forgetPulledChange(itemId: ItemId): void {
    delete this.entry(itemId).pulledAt
    this.markUnsaved(itemId, 'pulledAt')
  }

  /**
   * Marks the items pending, so their changes are pushed, and resolves once the marks are stored. Each
   * gets a new tick, keeping when the item first had changes waiting and why a push last skipped it.
   * It writes after the session has stopped too: an edit can still land while it shuts down, and the
   * Repo stores its doc as it closes. Once the database has closed, the write rejects. A mark whose
   * write fails, such as while storage is full, stays in memory, so this session still pushes it.
   */
  async markPending(itemIds: ItemId[]): Promise<void> {
    if (itemIds.length === 0) return
    const now = this.now()
    const marks = new Map<ItemId, PendingMark>()
    for (const itemId of itemIds) {
      const mark = renewPendingMark(this.items.get(itemId)?.pending, now)
      marks.set(itemId, mark)
      if (!this.stopped) this.entry(itemId).pending = mark
    }
    const written = new Map<ItemId, PendingMark>()
    await updateItemSyncRecords(this.deps.db, Array.from(marks.keys()), record => {
      const mark = marks.get(record.itemId)!
      const pending = { ...record.pending, ...mark, createdAt: Math.min(record.pending?.createdAt ?? Infinity, mark.createdAt) }
      written.set(record.itemId, pending)
      return { ...record, pending }
    })
    // The stored mark may be older, as a frozen session's or one this session couldn't load
    for (const [itemId, pending] of written) {
      const entry = this.items.get(itemId)
      if (entry?.pending?.tick === pending.tick) entry.pending = pending
    }
  }

  /**
   * Clears the item's mark if its tick is still `tick`, the one a push read before reading the item's
   * changes, so a push never clears an edit it didn't send. The stored mark is compared in the same
   * transaction, since a frozen session can still write one.
   */
  async clearPending(itemId: ItemId, tick: number): Promise<void> {
    await this.deps.db.update<ItemSyncRecord>(SYNC_LOG_STORES.items, [itemId], current => {
      if (current?.pending?.tick !== tick) return undefined
      const { pending: _, ...rest } = current
      return rest
    })
    const entry = this.items.get(itemId)
    if (entry?.pending?.tick === tick) delete entry.pending
  }

  /** Records why a push skipped the item on its mark, writing only when the reason changes */
  async recordPendingBlocked(itemId: ItemId, reason: PendingBlockReason): Promise<void> {
    const mark = this.items.get(itemId)?.pending
    if (!mark || mark.blocked === reason) return
    mark.blocked = reason
    await this.deps.db.update<ItemSyncRecord>(
      SYNC_LOG_STORES.items,
      [itemId],
      current => (current?.pending ? { ...current, pending: { ...current.pending, blocked: reason } } : undefined),
    )
  }

  /** The tick of the item's mark, or undefined if it isn't pending */
  getPendingTick(itemId: ItemId): number | undefined {
    return this.items.get(itemId)?.pending?.tick
  }

  /** Whether the item may have changes the server lacks */
  isPending(itemId: ItemId): boolean {
    return this.items.get(itemId)?.pending !== undefined
  }

  /** The items with pending marks */
  listPending(): ItemId[] {
    return Array.from(this.items)
      .filter(([, { pending }]) => pending !== undefined)
      .map(([itemId]) => itemId)
  }

  /** Every pending mark, by item */
  listPendingMarks(): Map<ItemId, PendingMark> {
    const marks = new Map<ItemId, PendingMark>()
    for (const [itemId, { pending }] of this.items) {
      if (pending) marks.set(itemId, pending)
    }
    return marks
  }

  /** Saves what this tab changed after the usual delay, such as to retry a save that failed */
  requestSave(): void {
    if (this.stopped) return
    this.saveDebounced()
  }

  /**
   * Saves what this tab changed now, such as when the page is hidden and may be closed. That includes
   * fields a failed save left unsaved, which no pending save would otherwise write.
   */
  flushPendingSave(): void {
    if (this.unsaved.size > 0 && !this.stopped) this.saveDebounced()
    this.saveDebounced.flush()
  }

  /** Like `save`, but logs a failure */
  private async persist(endedWaits?: ReadonlyMap<ItemId, number>): Promise<void> {
    try {
      await this.save(endedWaits)
    } catch (error) {
      log.error('Failed to save item sync records', error)
    }
  }

  /**
   * Writes the fields this tab changed, in one transaction, keeping the stored values of the rest.
   * Throws a failure, for callers that must know the records were saved, and the fields stay unsaved.
   *
   * The same transaction clears the awaiting marks in `endedWaits`, given as each item's tick. One that
   * has been set again since, here or by another session, stays.
   */
  async save(endedWaits: ReadonlyMap<ItemId, number> = new Map()): Promise<void> {
    this.saveDebounced.cancel()
    await this.saveMutex.runExclusive(async () => {
      if (this.unsaved.size === 0 && endedWaits.size === 0) return
      const changed = new Map(this.unsaved)
      this.unsaved.clear()
      // The values as they are now, which a change during the write can't alter
      const values = new Map(Array.from(changed.keys(), itemId => [itemId, { ...this.items.get(itemId) }]))
      this.saving = changed
      try {
        await updateItemSyncRecords(
          this.deps.db,
          Array.from(new Set([...changed.keys(), ...endedWaits.keys()])),
          stored => {
            const { itemId } = stored
            const fields = changed.get(itemId)
            const record = fields ? withChanges(stored, values.get(itemId)!, fields) : { ...stored }
            if (record.awaitingSnapshot === endedWaits.get(itemId)) delete record.awaitingSnapshot
            return record
          },
        )
      } catch (error) {
        for (const [itemId, fields] of changed) {
          const pending = this.unsaved.get(itemId)
          this.unsaved.set(itemId, pending ? new Set([...fields, ...pending]) : fields)
        }
        throw error
      } finally {
        this.saving = new Map()
      }
      for (const [itemId, tick] of endedWaits) {
        const entry = this.items.get(itemId)
        if (entry?.awaitingSnapshot === tick) delete entry.awaitingSnapshot
      }
    })
  }

  /** Saves what this tab changed, unless local data is being cleared. Called once, by the context's lifecycle. */
  async shutdown(options?: { clearLocalData?: boolean }): Promise<void> {
    this.stopped = true
    this.saveDebounced.cancel()
    if (!options?.clearLocalData) {
      await this.persist()
    }
    this.saveDebounced.cancel()
    this.items.clear()
    this.unsaved.clear()
    this.dirtyTicks.clear()
    this.unmergedVersions.clear()
    this.undecryptableVersions.clear()
    this.replacingUnknown.clear()
  }
}

/** Copies one field, removing it from `target` when `source` lacks it */
function copyField(target: ItemState, source: ItemState, field: ItemSyncField): void {
  if (source[field] === undefined) {
    delete target[field]
  } else {
    Object.assign(target, { [field]: source[field] })
  }
}

/** The stored record with this tab's changed fields written over it */
function withChanges(stored: ItemSyncRecord, mine: ItemState, fields: ReadonlySet<ItemSyncField>): ItemSyncRecord {
  const record: ItemSyncRecord = { ...stored }
  for (const field of fields) {
    if (field === 'baseVersion') {
      // Never lowered: a displaced (frozen) session can save after this one raised it
      const baseVersion = Math.max(stored.baseVersion ?? 0, mine.baseVersion ?? 0)
      if (baseVersion > 0) record.baseVersion = baseVersion
    } else if (field === 'pulledAt' && mine.pulledAt !== undefined && stored.pulledAt !== undefined) {
      // Keeps when the item first had them, as a displaced (frozen) session may have recorded them first
      record.pulledAt = Math.min(stored.pulledAt, mine.pulledAt)
    } else {
      copyField(record, mine, field)
    }
  }
  return record
}
