import type { ItemId, ManifestEntry } from '@vault/shared'

/** What a manifest sync knows about an item quarantined in manual recovery */
export interface QuarantinedItem {
  /**
   * The server version this device saw fail (e.g. a snapshot it couldn't decrypt). Absent for entries
   * stored before it was recorded and for quarantines that aren't tied to a server version.
   */
  serverVersion?: number
}

export interface SyncDeltas {
  missingIds: ItemId[]
  upstreamIds: ItemId[]
  /** Items this device has live that the server has deleted */
  serverDeletedIds: ItemId[]
  /** The server versions of deletes this device hasn't recorded, including those of `serverDeletedIds` */
  deletedVersionUpdates: [ItemId, number][]
  /** Quarantined items the server has deleted and this device doesn't have live, so nothing is left to recover */
  deletedQuarantinedIds: ItemId[]
  knownSet: Set<ItemId>
  tombstoneSet: Set<ItemId>
}

export interface CalculateSyncDeltasParams {
  manifest: ManifestEntry[]
  force: boolean
  knownItemIds: ItemId[]
  tombstoneItemIds: ItemId[]
  quarantinedMap: Map<ItemId, QuarantinedItem>
  baseVersions: ReadonlyMap<ItemId, number>
}

/** The inputs both directions of reconciliation share */
interface DeltaContext
  extends Pick<CalculateSyncDeltasParams, 'manifest' | 'force' | 'quarantinedMap' | 'baseVersions'> {
  activeSet: Set<ItemId>
  tombstoneSet: Set<ItemId>
  /** Active and tombstoned items: everything this device has locally */
  knownSet: Set<ItemId>
}

function calculateInboundDeltas(ctx: DeltaContext) {
  const serverDeletedIds: ItemId[] = []
  const deletedVersionUpdates: [ItemId, number][] = []
  const deletedQuarantinedIds: ItemId[] = []
  const missingIds: ItemId[] = []

  for (const entry of ctx.manifest) {
    const id = entry.itemId
    if (!id) continue
    const serverVersion = entry.version
    const baseVersion = ctx.baseVersions.get(id) ?? 0

    // Before the quarantine check: deletes are terminal, so a quarantine never holds one back
    if (entry.isDeleted) {
      if (ctx.activeSet.has(id)) {
        // Item exists locally and is active, but the server manifest indicates it is deleted:
        // apply the tombstone locally, which puts it in the index's tombstones
        serverDeletedIds.push(id)
        deletedVersionUpdates.push([id, serverVersion])
        continue
      }
      if (ctx.quarantinedMap.has(id)) deletedQuarantinedIds.push(id)
      if (serverVersion > baseVersion) {
        // Deleted on the server and not active here (a fresh login, or already deleted). A deleted
        // entry is never fetched, so recording its version is all there is to do.
        deletedVersionUpdates.push([id, serverVersion])
      }
      continue
    }

    // If not forced and item is currently quarantined in manual recovery, skip it unless the server
    // has a newer version than the one that failed. Versions are server-assigned, so this doesn't
    // depend on this device's clock. A failed hydration doesn't advance `baseVersion`, so the version
    // recorded at quarantine time stops a failing snapshot being re-fetched on every sync; entries
    // without one fall back to `baseVersion`.
    const quarantined = ctx.quarantinedMap.get(id)
    if (!ctx.force && quarantined) {
      const failedVersion = Math.max(quarantined.serverVersion ?? 0, baseVersion)
      if (serverVersion <= failedVersion) {
        continue
      }
    }

    // If the item is already tombstoned locally, the local tombstone is terminal and authoritative.
    // Do NOT fetch older or concurrent active snapshot from server, which would cause resurrection.
    if (ctx.tombstoneSet.has(id)) {
      continue
    }

    // If the item was quarantined and not skipped above (either force is true or server has a newer version),
    // fetch it immediately to retry recovery.
    if (ctx.quarantinedMap.has(id)) {
      missingIds.push(id)
      continue
    }

    if (!ctx.knownSet.has(id) || serverVersion > baseVersion) {
      missingIds.push(id)
    }
  }

  return { missingIds, serverDeletedIds, deletedVersionUpdates, deletedQuarantinedIds }
}

function calculateUpstreamDeltas(
  ctx: DeltaContext,
  inbound: Pick<SyncDeltas, 'missingIds' | 'serverDeletedIds'>,
): ItemId[] {
  const serverManifestIds = new Set(ctx.manifest.map(entry => entry.itemId))
  const serverDeletedSet = new Set(
    ctx.manifest
      .filter(entry => entry.isDeleted === true)
      .map(entry => entry.itemId),
  )
  const missingSet = new Set(inbound.missingIds)
  const locallyTombstonedSet = new Set(inbound.serverDeletedIds)

  const upstreamIds: ItemId[] = []
  for (const localId of ctx.knownSet) {
    if (missingSet.has(localId) || locallyTombstonedSet.has(localId)) continue
    // Quarantined items wait for manual recovery. Pushing them again would just fail and
    // quarantine them again on every manifest sync.
    if (!ctx.force && ctx.quarantinedMap.has(localId)) continue

    if (!serverManifestIds.has(localId)) {
      // A tombstone for an ID the server has never seen writes nothing, so pushing it again would
      // repeat on every manifest sync. Another device that has the item live uploads it, and then
      // the tombstone branch below pushes this deletion.
      if (ctx.tombstoneSet.has(localId)) continue
      // Item exists locally but is completely missing from server manifest
      upstreamIds.push(localId)
    } else if (ctx.tombstoneSet.has(localId)) {
      // If tombstoned locally, push upstream ONLY if server still has an active snapshot
      if (!serverDeletedSet.has(localId)) {
        upstreamIds.push(localId)
      }
    }
  }
  return upstreamIds
}

export function calculateSyncDeltas(params: CalculateSyncDeltasParams): SyncDeltas {
  const activeSet = new Set(params.knownItemIds)
  // Every path that removes an item from the index records it among the tombstones
  // (AutomergeIndexManager.removeItemIds), so the index alone says what this device has deleted
  const tombstoneSet = new Set(params.tombstoneItemIds)
  const knownSet = new Set([...activeSet, ...tombstoneSet])

  const ctx: DeltaContext = {
    manifest: params.manifest,
    force: params.force,
    quarantinedMap: params.quarantinedMap,
    baseVersions: params.baseVersions,
    activeSet,
    tombstoneSet,
    knownSet,
  }

  const inbound = calculateInboundDeltas(ctx)

  // Two-Way Manifest Reconciliation (Upstream):
  // Identify local items that need to be pushed as snapshots to the server.
  // Exclude items that were just locally tombstoned.
  const upstreamIds = calculateUpstreamDeltas(ctx, inbound)

  return { ...inbound, upstreamIds, knownSet, tombstoneSet }
}
