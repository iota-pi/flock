import type { ItemId } from '@vault/shared'
import type { VaultDoc } from '../shared/types'
import { createLogger } from '../utils/logger'
import type { CalculateSyncDeltasParams, SyncDeltas } from './calculateSyncDeltas'
import type { AutomergeDocStore } from './docStore'
import type { LegacyHooks } from './domain'
import type { ItemSyncState } from './ItemSyncState'
import type { SnapshotSchedule } from './SnapshotSchedule'

const log = createLogger('Level4Migration')

export interface Level4MigrationDeps {
  /** The hooks to run, each only if it's set */
  hooks: Pick<LegacyHooks, 'uploadHeadlessSnapshots' | 'reapplyLostDeletes'>
  docStore: Pick<AutomergeDocStore, 'getAutomergeItem'>
  itemSyncState: Pick<ItemSyncState, 'isDirty'>
  snapshotSchedule: Pick<SnapshotSchedule, 'markItemDirty'>
  storeItems: (items: VaultDoc[]) => Promise<unknown>
}

/**
 * What level 4 of the migration needs from each manifest sync (see "Level 4" in
 * docs/vault-extraction.md). `ManifestSyncManager` calls it, and only the migration app has one. The
 * rest of level 4 runs before the engine syncs. It all goes when level 4 is retired.
 */
export class Level4Migration {
  /** The items the last manifest sync found with a headless snapshot, or null before one has run */
  private headlessUploads: Set<ItemId> | null = null

  constructor(private readonly deps: Level4MigrationDeps) {}

  /**
   * Queues a snapshot upload for every known, live item that isn't quarantined and whose snapshot on
   * the server has no heads. Those were written before snapshots had heads, so they can't show
   * whether they hold the changes this device pulled (snapshot coverage's S2), and the main app
   * doesn't upload them. Each new snapshot has heads.
   */
  queueHeadlessSnapshots(
    { manifest, knownItemIds, tombstoneItemIds, quarantinedMap }: Pick<
      CalculateSyncDeltasParams,
      'manifest' | 'knownItemIds' | 'tombstoneItemIds' | 'quarantinedMap'
    >,
  ): void {
    if (!this.deps.hooks.uploadHeadlessSnapshots) return
    const known = new Set(knownItemIds)
    const tombstones = new Set(tombstoneItemIds)
    const headless = manifest
      .filter(entry => (
        !entry.heads
        && !entry.isDeleted
        && known.has(entry.itemId)
        && !tombstones.has(entry.itemId)
        && !quarantinedMap.has(entry.itemId)
      ))
      .map(entry => entry.itemId)
    this.headlessUploads = new Set(headless)
    if (headless.length > 0) {
      log.info(`Uploading ${headless.length} snapshots that have no heads`)
      for (const itemId of headless) this.deps.snapshotSchedule.markItemDirty(itemId)
    }
  }

  /**
   * Whether every item the last manifest sync found with a headless snapshot has uploaded a new one,
   * or none was found, which the device's recorded level waits for. False until a manifest sync has
   * run, and always true without the hook.
   */
  hasUploadedHeadlessSnapshots(): boolean {
    if (!this.deps.hooks.uploadHeadlessSnapshots) return true
    const uploads = this.headlessUploads
    if (uploads === null) return false
    for (const itemId of uploads) {
      if (this.deps.itemSyncState.isDirty(itemId)) return false
    }
    return true
  }

  /**
   * Deletes the docs of items the index has tombstoned but whose doc is live, which the upstream
   * deltas push because the server copy is live too. That happens when a crash lost the doc's
   * delete before the doc was saved, on builds before 2026-11-27 that tombstoned the index first.
   * The tombstone is terminal, so the delete stands. Without this the device would push a live
   * snapshot on every manifest sync, and the server copy would never be deleted. It must run before
   * those items are queued.
   */
  async reapplyLostDeletes({ upstreamIds, tombstoneSet }: Pick<SyncDeltas, 'upstreamIds' | 'tombstoneSet'>): Promise<void> {
    if (!this.deps.hooks.reapplyLostDeletes) return
    const lostDeletes: VaultDoc[] = []
    for (const id of upstreamIds) {
      if (!tombstoneSet.has(id)) continue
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
}
