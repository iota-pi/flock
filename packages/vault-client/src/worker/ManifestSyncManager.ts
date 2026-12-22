import type { VaultDoc } from '../shared/types'
import type { AutomergeDocStore, AutomergeIndexManager } from './docStore'
import type { SnapshotSchedule } from './SnapshotSchedule'
import type { ItemId, ManifestEntry } from '@vault/shared'
import type { SyncApiClient } from './SyncApiClient'
import type { StoreItemsOptions } from './ItemOperations'
import type { RecoveryManager } from './RecoveryManager'
import type { SyncSessionState } from './SyncSessionState'
import { checkAlive, isAbortError } from '../utils/abort'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { calculateSyncDeltas, type QuarantinedItem, type SyncDeltas } from './calculateSyncDeltas'
import type { ManifestHydrator } from './ManifestHydrator'
import type { ManifestSyncOutcome } from './ItemReconciler'
import { findSnapshotsCoveredLocally } from './findSnapshotsCoveredLocally'
import { areHeadsEqual } from './utils/automerge'
import type { ItemSyncState } from './ItemSyncState'
import type { KeyProvider } from '../keys/Keyring'
import { createLogger } from '../utils/logger'
import { difference } from 'lodash-es'

const log = createLogger('ManifestSyncManager')

const MANIFEST_SYNC_MIN_GAP_MS = SYNC_TIMEOUTS.manifestSyncMinGap
const MANIFEST_SYNC_INTERVAL_MS = SYNC_TIMEOUTS.manifestSyncInterval
const UPSTREAM_SNAPSHOT_DEBOUNCE_MS = SYNC_TIMEOUTS.upstreamSnapshotDebounce
const PULLED_CHANGES_GRACE_MS = SYNC_TIMEOUTS.pulledChangesGrace

export interface ManifestSyncManagerDeps {
  accountId: string
  /** Nothing starts once the session is shutting down */
  session: Pick<SyncSessionState, 'isShutdown'>
  docStore: AutomergeDocStore
  indexManager: AutomergeIndexManager
  /** Queues items owing the server a snapshot, and makes the queued ones due */
  snapshotSchedule: Pick<SnapshotSchedule, 'requestNow' | 'markItemDirty' | 'markItemsDirtyNow' | 'deleteDirtyItem'>
  keys: KeyProvider
  recoveryManager: RecoveryManager
  apiClient: SyncApiClient
  /** Fetches the snapshots the manifest shows this device lacks, and merges them in */
  hydrator: Pick<ManifestHydrator, 'fetchAndHydrateRemoteItems'>
  storeItems: (items: VaultDoc[], options?: StoreItemsOptions) => Promise<void>
  /** Called once a sync has fetched the manifest and merged what it could */
  onManifestSynced?: (outcome: ManifestSyncOutcome) => void
  /** The items' base versions, which are dirty, and their unconfirmed pulls for snapshot coverage's S2 */
  itemSyncState: Pick<
    ItemSyncState,
    | 'listBaseVersions'
    | 'recordMerged'
    | 'listUnconfirmedPulls'
    | 'confirmPulledChanges'
    | 'dirtyCount'
    | 'isDirty'
    | 'awaitSnapshots'
    | 'listAwaitingSnapshot'
    | 'stopAwaitingSnapshots'
    | 'listDirty'
  >
  /** Fetches the manifest on every sync, rather than at most every `manifestSyncMinGap` on a device that has items */
  fetchManifestEverySync?: boolean
  /**
   * Uploads a snapshot of every known, live item whose server snapshot has no heads (see
   * `LegacyHooks.uploadHeadlessSnapshots`). Level 4.
   */
  uploadHeadlessSnapshots?: boolean
  /** Deletes docs the index has tombstoned but that are live (see `LegacyHooks.reapplyLostDeletes`). Level 4. */
  reapplyLostDeletes?: boolean
  /** Moves settings that predate the settings document into it (see AccountSettings) */
  migrateLegacySettings?: () => Promise<void>
  /**
   * Called, without waiting for it, after a sync in which every item hydrated, or one skipped because
   * such a sync ran recently
   */
  onSyncedWithoutFailures?: () => void
}

export type SyncResult = { added: ItemId[], success: boolean }

/**
 * How strongly a manifest sync is wanted, weakest first. `due` is skipped within `manifestSyncMinGap`
 * of the last clean sync (unless the device has no items), `now` ignores that gap, and `force` also
 * fetches quarantined items and every item the server has a newer copy of.
 */
export type ManifestMode = 'due' | 'now' | 'force'

/** What a manifest sync came to, and whether it fetched the manifest (a skipped one didn't) */
export type ManifestPhaseResult = SyncResult & { fetchedManifest: boolean }

const MODE_STRENGTH: Record<ManifestMode, number> = { due: 0, now: 1, force: 2 }

function strongerMode(a: ManifestMode | undefined, b: ManifestMode): ManifestMode {
  return a !== undefined && MODE_STRENGTH[a] >= MODE_STRENGTH[b] ? a : b
}

/**
 * A time this device recorded, or 0 if it's later than now. The clock was ahead then and has since been
 * corrected, so whatever counts from that time would otherwise wait until real time caught up with it.
 */
function ignoreFutureTime(time: number, now: number): number {
  return time > now ? 0 : time
}

/**
 * Runs the account's manifest syncs. Only a poll runs one, passing its abort signal, so a sync stops
 * with the poll that runs it and no two overlap. Anything else that wants one requests it.
 */
export class ManifestSyncManager {
  private readonly isAlive = () => !this.deps.session.isShutdown

  /** The strongest mode requested since the last sync started */
  private requested: ManifestMode | undefined
  private lastSyncResult: ManifestPhaseResult | undefined
  /** The persisted time of the last clean sync, once read */
  private lastCleanAt: number | undefined
  /** When a sync last fetched the manifest, clean or not, so one with item failures retries hourly */
  private lastAttemptAt = 0
  /** The items the last manifest sync found with a headless snapshot, or null before one has run */
  private headlessUploads: Set<ItemId> | null = null

  constructor(private readonly deps: ManifestSyncManagerDeps) {}

  /** Requests a sync at `mode` or stronger, which the next poll runs unless a sync starts before then */
  request(mode: ManifestMode): void {
    this.requested = strongerMode(this.requested, mode)
  }

  /** The result of the last sync that didn't throw, a new object each time, or undefined before one */
  get lastResult(): ManifestPhaseResult | undefined {
    return this.lastSyncResult
  }

  /**
   * When `runDue` next has work, for scheduling polls: now while a sync is requested,
   * otherwise `manifestSyncMinGap` after the last clean sync or `manifestSyncInterval` after the last
   * one that fetched the manifest, whichever is later. Undefined once the session is shutting down,
   * and before the last clean sync's time has been read.
   */
  getDueAt(now = Date.now()): number | undefined {
    if (!this.isAlive()) return undefined
    if (this.requested !== undefined) return now
    return this.getPeriodicDueAt(now)
  }

  private getPeriodicDueAt(now: number): number | undefined {
    if (this.lastCleanAt === undefined) return undefined
    return Math.max(
      ignoreFutureTime(this.lastCleanAt, now) + MANIFEST_SYNC_MIN_GAP_MS,
      ignoreFutureTime(this.lastAttemptAt, now) + MANIFEST_SYNC_INTERVAL_MS,
    )
  }

  /** The time of the last clean sync, which is read from storage once per session */
  private async loadLastCleanAt(): Promise<number> {
    this.lastCleanAt ??= await this.deps.indexManager.getLastManifestSyncTime()
    return this.lastCleanAt
  }

  /** Runs a sync if one is requested or the periodic one is due, and returns null if not. Throws as `sync` does. */
  async runDue(signal: AbortSignal): Promise<ManifestPhaseResult | null> {
    checkAlive(signal, this.isAlive)
    await this.loadLastCleanAt()
    const now = Date.now()
    const dueAt = this.getDueAt(now)
    if (dueAt !== undefined && now < dueAt) return null
    return this.sync('due', signal)
  }

  /**
   * Runs a sync at `mode`, or at the requested one if that's stronger. It takes the request as it
   * starts, so one made while it runs waits for the next sync, and puts it back if it throws. A `now`
   * or `force` sync always fetches the manifest or throws. A `due` one may skip itself, which still
   * uses up a `due` request, or that would keep the poll due.
   *
   * A manifest that can't be fetched throws, which fails the poll (rule 4). An abort or a shutdown
   * throws too, so the poll stops there. Items that fail to hydrate don't throw: they are left for the
   * next sync.
   */
  async sync(mode: ManifestMode, signal: AbortSignal): Promise<ManifestPhaseResult> {
    checkAlive(signal, this.isAlive)
    const { requested } = this
    this.requested = undefined
    try {
      const result = await this.executeSync(strongerMode(requested, mode), signal)
      this.lastSyncResult = result
      return result
    } catch (error) {
      if (requested !== undefined) this.request(requested)
      throw error
    }
  }

  private shouldSkipSync(mode: ManifestMode, hasKnownItems: boolean, timeSinceLastSync: number): boolean {
    if (this.deps.fetchManifestEverySync) return false
    return mode === 'due' && hasKnownItems && timeSinceLastSync < MANIFEST_SYNC_MIN_GAP_MS
  }

  /** Throws if the manifest can't be fetched, so the poll fails and backs off (rule 4) */
  private async fetchRemoteManifest(signal: AbortSignal): Promise<ManifestEntry[]> {
    checkAlive(signal, this.isAlive)
    const manifestResponse = await this.deps.apiClient.fetchManifest({ account: this.deps.accountId }, { signal })
    this.lastAttemptAt = Date.now()
    return manifestResponse.manifest
  }

  private async collectLocalSyncState(signal: AbortSignal) {
    const tombstoneItemIds = await this.deps.indexManager.listTombstoneIds()
    const localVersionsMap = this.listLocalVersions()
    checkAlive(signal, this.isAlive)

    const quarantinedMap = new Map<ItemId, QuarantinedItem>()
    try {
      const recoveryEntries = await this.deps.recoveryManager.listRecoveryItems()
      checkAlive(signal, this.isAlive)
      for (const entry of recoveryEntries) {
        quarantinedMap.set(entry.itemId, { serverVersion: entry.serverVersion })
      }
    } catch (err) {
      if (signal.aborted || isAbortError(err)) throw err
      log.warn('Failed to read manual recovery entries', err)
    }

    return { tombstoneItemIds, quarantinedMap, localVersionsMap }
  }

  /** Items waiting for a snapshot the server turns out not to have, not even a deleted one, stop waiting */
  private async releaseItemsMissingFromServer(manifest: ManifestEntry[]): Promise<void> {
    const { itemSyncState } = this.deps
    const awaiting = itemSyncState.listAwaitingSnapshot()
    if (awaiting.length === 0) return
    const serverItemIds = new Set(manifest.map(entry => entry.itemId))
    await itemSyncState.stopAwaitingSnapshots(awaiting.filter(itemId => !serverItemIds.has(itemId)))
  }

  /**
   * Holds the uploads of items whose newer server snapshot couldn't be merged, until a later sync merges
   * it. The sync still counts as having caught the device up, and its log rows may have expired, so an
   * upload could replace the only copy of another device's changes. An item this device doesn't have yet
   * is held too, since the log may still create it without all its snapshot holds. One quarantined for
   * this very snapshot, which only a forced sync fetches again, is left as its quarantine left it.
   */
  private async holdUnmergedItems(
    unmerged: ItemId[],
    manifest: ManifestEntry[],
    quarantinedMap: ReadonlyMap<ItemId, QuarantinedItem>,
  ): Promise<void> {
    if (unmerged.length === 0) return
    const versions = new Map(manifest.map(entry => [entry.itemId, entry.version]))
    const isKnownFailure = (itemId: ItemId) => (
      (versions.get(itemId) ?? 0) <= (quarantinedMap.get(itemId)?.serverVersion ?? -1)
    )
    await this.deps.itemSyncState.awaitSnapshots(unmerged.filter(itemId => !isKnownFailure(itemId)))
  }

  /**
   * Each item's base version, and whether it's queued for a snapshot. One awaiting the server's counts
   * as having none, whatever its record says, so that snapshot is fetched or found in the doc.
   */
  private listLocalVersions(): Map<ItemId, { baseVersion: number; isDirty: boolean }> {
    const { itemSyncState } = this.deps
    const result = new Map<ItemId, { baseVersion: number; isDirty: boolean }>()
    for (const [itemId, baseVersion] of itemSyncState.listBaseVersions()) {
      result.set(itemId, { baseVersion, isDirty: itemSyncState.isDirty(itemId) })
    }
    for (const itemId of itemSyncState.listAwaitingSnapshot()) {
      result.set(itemId, { baseVersion: 0, isDirty: itemSyncState.isDirty(itemId) })
    }
    for (const itemId of itemSyncState.listDirty()) {
      if (!result.has(itemId)) result.set(itemId, { baseVersion: 0, isDirty: true })
    }
    return result
  }

  private async checkGating(
    mode: ManifestMode,
    signal: AbortSignal,
  ): Promise<{ skip: boolean; hasKnownItems: boolean; knownItemIds: ItemId[] }> {
    checkAlive(signal, this.isAlive)
    const knownItemIds = await this.deps.indexManager.listItemIds()
    const lastCleanAt = await this.loadLastCleanAt()
    const now = Date.now()
    const lastManifestSyncTime = ignoreFutureTime(lastCleanAt, now)

    const hasKnownItems = knownItemIds.length > 0
    const timeSinceLastSync = lastManifestSyncTime > 0 ? now - lastManifestSyncTime : Infinity
    const skip = this.shouldSkipSync(mode, hasKnownItems, timeSinceLastSync)

    return { skip, hasKnownItems, knownItemIds }
  }

  /**
   * Makes every dirty item due, for the poll's snapshot phase to upload once the server's snapshots
   * have merged. Not past a quota deferral, or every manifest sync of an account at its quota would
   * send a batch to be refused.
   */
  private makeDirtyItemsDue(): void {
    // With nothing dirty, the request would make a later edit's snapshot due at once
    if (this.deps.itemSyncState.dirtyCount === 0) return
    this.deps.snapshotSchedule.requestNow()
  }

  private async recordSyncCompletion(hasFailures: boolean): Promise<void> {
    if (!hasFailures) {
      const now = Date.now()
      await this.deps.indexManager.updateLastManifestSyncTime(now)
      this.lastCleanAt = now
    } else {
      log.warn(
        'Some batches or items failed to sync; lastManifestSyncTime not updated to allow retry',
      )
    }
  }

  private async executeSync(mode: ManifestMode, signal: AbortSignal): Promise<ManifestPhaseResult> {
    const force = mode === 'force'
    const gating = await this.checkGating(mode, signal)
    if (gating.skip) {
      // Only a sync without failures records the time that lets later syncs be skipped
      this.deps.onSyncedWithoutFailures?.()
      return { added: [], success: true, fetchedManifest: false }
    }

    const manifest = await this.fetchRemoteManifest(signal)
    checkAlive(signal, this.isAlive)
    await this.releaseItemsMissingFromServer(manifest)
    checkAlive(signal, this.isAlive)

    const localState = await this.collectLocalSyncState(signal)
    checkAlive(signal, this.isAlive)

    this.uploadHeadlessSnapshots(manifest, gating.knownItemIds, localState)

    if (!force) {
      await this.skipSnapshotsCoveredLocally(manifest, gating.knownItemIds, localState, signal)
      checkAlive(signal, this.isAlive)
    }

    // Step 1: Calculate sync deltas
    const deltas = calculateSyncDeltas({
      manifest,
      force,
      knownItemIds: gating.knownItemIds,
      tombstoneItemIds: localState.tombstoneItemIds,
      quarantinedMap: localState.quarantinedMap,
      localVersionsMap: localState.localVersionsMap,
    })

    // Step 2: Queue local updates
    await this.pushLocalUpdates(deltas)
    checkAlive(signal, this.isAlive)

    let added: ItemId[] = []
    let unmerged: ItemId[] = []
    let hasFailures = false

    // Step 3: Fetch and hydrate remote items
    if (deltas.missingIds.length > 0) {
      const hydrationResult = await this.deps.hydrator.fetchAndHydrateRemoteItems(
        {
          missingIds: deltas.missingIds,
          knownSet: deltas.knownSet,
          tombstoneSet: deltas.tombstoneSet,
        },
        signal,
      )
      added = hydrationResult.added
      unmerged = difference(hydrationResult.unmerged, hydrationResult.quarantined)
      hasFailures = hydrationResult.hasFailures
      // Before anything can stop the sync, which would leave the items free to upload
      await this.holdUnmergedItems(hydrationResult.unmerged, manifest, localState.quarantinedMap)
      checkAlive(signal, this.isAlive)
    }

    // Step 4: Leave the dirty items to the poll's snapshot phase
    this.makeDirtyItemsDue()

    this.deps.onManifestSynced?.({ serverItemIds: manifest.map(entry => entry.itemId), unmerged })

    await this.migrateLegacySettings()
    checkAlive(signal, this.isAlive)

    await this.recordSyncCompletion(hasFailures)

    if (!hasFailures) {
      this.deps.onSyncedWithoutFailures?.()
    }

    return { added, success: !hasFailures, fetchedManifest: true }
  }

  private async pushLocalUpdates(deltas: SyncDeltas): Promise<void> {
    if (deltas.locallyTombstonedSnapshots.length > 0) {
      try {
        await this.deps.storeItems(deltas.locallyTombstonedSnapshots, { markDirty: false })
      } finally {
        for (const item of deltas.locallyTombstonedSnapshots) {
          this.deps.snapshotSchedule.deleteDirtyItem(item.id)
        }
      }
    }

    if (deltas.deletedVersionUpdates.length > 0) {
      for (const [id] of deltas.deletedVersionUpdates) {
        this.deps.snapshotSchedule.deleteDirtyItem(id)
      }
      // The tombstones must be stored before the base version says this device has them (rule 1)
      await this.deps.docStore.flushToStorage(deltas.locallyTombstonedSnapshots.map(item => item.id))
      await this.deps.itemSyncState.recordMerged(
        deltas.deletedVersionUpdates.map(([itemId, version]) => ({ itemId, version })),
      )
    }

    if (this.deps.reapplyLostDeletes) {
      await this.reapplyLostDeletes(deltas)
    }

    for (const id of deltas.upstreamIds) {
      this.deps.snapshotSchedule.markItemDirty(id, UPSTREAM_SNAPSHOT_DEBOUNCE_MS)
    }
  }

  /**
   * Deletes the docs of items the index has tombstoned but whose doc is live, which the upstream
   * deltas push because the server copy is live too. That happens when a crash lost the doc's
   * delete before the Repo saved it, on builds before 2026-11-27 that tombstoned the index first.
   * The tombstone is terminal, so the delete stands. Without this the device would push a live
   * snapshot on every manifest sync, and the server copy would never be deleted. Level 4.
   */
  private async reapplyLostDeletes(deltas: SyncDeltas): Promise<void> {
    const lostDeletes: VaultDoc[] = []
    for (const id of deltas.upstreamIds) {
      if (!deltas.tombstoneSet.has(id)) continue
      const item = await this.deps.docStore.getAutomergeItem(id)
      if (item && item.deleted !== true) {
        lostDeletes.push({ id, deleted: true })
      }
    }
    if (lostDeletes.length > 0) {
      log.warn('Deleting docs the index has tombstoned', { itemIds: lostDeletes.map(item => item.id) })
      await this.deps.storeItems(lostDeletes)
    }
  }

  /**
   * Raises `baseVersion` to the server's for items whose snapshot this device already has, so that
   * the deltas don't fetch them.
   *
   * A device that holds changes must upload them if nobody else does (rule S2 of snapshot coverage).
   * So an item whose doc holds this snapshot and more gets a new one, once the author of any pulled
   * changes has had its chance.
   */
  private async skipSnapshotsCoveredLocally(
    manifest: ManifestEntry[],
    knownItemIds: ItemId[],
    localState: Awaited<ReturnType<ManifestSyncManager['collectLocalSyncState']>>,
    signal: AbortSignal,
  ): Promise<void> {
    const unconfirmedPulls = this.deps.itemSyncState.listUnconfirmedPulls()
    const now = Date.now()
    const isPastGrace = (itemId: ItemId) => {
      const pulledAt = unconfirmedPulls.get(itemId)
      return pulledAt !== undefined && ignoreFutureTime(pulledAt, now) <= now - PULLED_CHANGES_GRACE_MS
    }
    const forgotten = this.forgetDeletedPulls(manifest, unconfirmedPulls)
    const found = await findSnapshotsCoveredLocally({
      manifest,
      activeItemIds: knownItemIds,
      tombstoneItemIds: localState.tombstoneItemIds,
      quarantinedMap: localState.quarantinedMap,
      localVersionsMap: localState.localVersionsMap,
      unconfirmedPulls,
      keys: this.deps.keys,
      docStore: this.deps.docStore,
      signal,
      isAlive: this.isAlive,
    })
    checkAlive(signal, this.isAlive)

    // Before the base versions, so one save writes both: a crash that kept only a base version would
    // leave nothing to say the item owes a snapshot
    const confirmed = new Set<ItemId>()
    for (const { itemId, heads, docHeads, isNewer } of found) {
      if (areHeadsEqual(heads, docHeads)) {
        if (unconfirmedPulls.has(itemId)) confirmed.add(itemId)
      } else if (isNewer || isPastGrace(itemId)) {
        this.deps.snapshotSchedule.markItemDirty(itemId, UPSTREAM_SNAPSHOT_DEBOUNCE_MS)
      }
    }

    const covered = found.filter(snapshot => snapshot.isNewer)
    for (const { itemId, version } of covered) {
      const isDirty = localState.localVersionsMap.get(itemId)?.isDirty ?? false
      localState.localVersionsMap.set(itemId, { baseVersion: version, isDirty })
    }
    if (covered.length > 0) {
      // The doc may hold the snapshot only in memory, such as changes pulled moments ago. Saving an
      // unchanged doc is a no-op.
      await this.deps.docStore.flushToStorage(covered.map(({ itemId }) => itemId))
      await this.deps.itemSyncState.recordMerged(covered.map(({ itemId, version, heads }) => ({
        itemId,
        version,
        heads,
        doc: this.deps.docStore.readLoadedDoc(itemId),
        isPullConfirmed: confirmed.has(itemId),
      })))
      log.info(`Skipped fetching ${covered.length} snapshots this device already has`)
    }

    // The rest have no newer snapshot to record
    for (const { itemId } of covered) confirmed.delete(itemId)
    await this.deps.itemSyncState.confirmPulledChanges([...forgotten, ...confirmed])
  }

  /**
   * Drops the unconfirmed pulls of deleted items, which `findSnapshotsCoveredLocally` can't check: a
   * deleted item never gets another snapshot. Returns them.
   */
  private forgetDeletedPulls(manifest: ManifestEntry[], unconfirmedPulls: ReadonlyMap<ItemId, number>): ItemId[] {
    if (unconfirmedPulls.size === 0) return []
    return manifest
      .filter(entry => entry.isDeleted && unconfirmedPulls.has(entry.itemId))
      .map(entry => entry.itemId)
  }

  /**
   * Whether every item the last manifest sync found with a headless snapshot has uploaded a new one,
   * or none was found. False until a manifest sync has run. Level 4.
   */
  hasUploadedHeadlessSnapshots(): boolean {
    const uploads = this.headlessUploads
    if (uploads === null) return false
    for (const itemId of uploads) {
      if (this.deps.itemSyncState.isDirty(itemId)) return false
    }
    return true
  }

  /**
   * Queues a snapshot upload for every known, live item that isn't quarantined and whose snapshot on
   * the server has no heads. Those were written before snapshots had heads, so they can't show
   * whether they hold the changes this device pulled (snapshot coverage's S2), and the main app
   * doesn't upload them. Each new snapshot has heads. Level 4.
   */
  private uploadHeadlessSnapshots(
    manifest: ManifestEntry[],
    knownItemIds: ItemId[],
    localState: Awaited<ReturnType<ManifestSyncManager['collectLocalSyncState']>>,
  ): void {
    if (!this.deps.uploadHeadlessSnapshots) return
    const known = new Set(knownItemIds)
    const tombstones = new Set(localState.tombstoneItemIds)
    const headless = manifest
      .filter(entry => (
        !entry.heads
        && !entry.isDeleted
        && known.has(entry.itemId)
        && !tombstones.has(entry.itemId)
        && !localState.quarantinedMap.has(entry.itemId)
      ))
      .map(entry => entry.itemId)
    this.headlessUploads = new Set(headless)
    if (headless.length > 0) {
      log.info(`Uploading ${headless.length} snapshots that have no heads`)
      this.deps.snapshotSchedule.markItemsDirtyNow(headless)
    }
  }

  private async migrateLegacySettings() {
    if (!this.deps.migrateLegacySettings) return
    try {
      await this.deps.migrateLegacySettings()
    } catch (error) {
      log.warn('Legacy settings migration skipped (will retry on next sync):', error)
    }
  }
}
