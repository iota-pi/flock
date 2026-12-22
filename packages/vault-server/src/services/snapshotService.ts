import type { z } from 'zod'
import type { SnapshotConflict, VaultItem, VaultDriver } from '../drivers/vaultDriver'
import type { PutSnapshotBatchSchema, ItemId } from '@vault/shared'
import { QuotaExceededError } from '../errors'

export type PutSnapshotInput = z.infer<typeof PutSnapshotBatchSchema>

export interface PersistSnapshotsResult {
  /** Whether no write failed. A conflict isn't a failure, so only `results` says what was stored. */
  success: boolean
  /** How many of the `total` snapshots were stored, which is how many `results` there are */
  persisted: number
  total: number
  results: Array<{ itemId: ItemId; version: number }>
  /**
   * The snapshots refused because the item has a newer version than their `baseVersion`, with what is
   * stored. They're in neither `results` nor the storage used. Left out when there are none.
   */
  conflicts?: SnapshotConflict[]
}

/** The account's storage as it was when the request came in */
export interface StorageAllowance {
  /** The account's `storageBytes` */
  usedBytes: number
  quotaBytes: number
}

/**
 * Persists a batch of encrypted item snapshots, each written on its own. Logs any write that fails
 * and reports which ones were persisted, and which were refused for a newer stored version.
 *
 * An account at its storage quota can still delete items. Its tombstones are written without their
 * payloads, which the driver would drop anyway, and so only mark items it already has deleted (it
 * doesn't create rows for payload-less tombstones). A batch that still carries a live snapshot is
 * turned away whole with `QuotaExceededError`. Rejecting single items instead would get them
 * quarantined, though nothing is wrong with them.
 */
export async function persistSnapshots(
  vault: VaultDriver,
  input: PutSnapshotInput,
  storage: StorageAllowance,
): Promise<PersistSnapshotsResult> {
  const atQuota = storage.usedBytes >= storage.quotaBytes
  if (atQuota && input.snapshots.some(snapshot => snapshot.snapshot && !snapshot.deleted)) {
    throw new QuotaExceededError(`Account has used ${storage.usedBytes} of its ${storage.quotaBytes} bytes of storage`)
  }
  // Clients send a deleted item the server has never seen with its full payload, so its tombstone
  // creates a manifest row; older clients sent every tombstone that way. Exempting those from the
  // quota as they are would let them create rows past it, so at the quota they lose the payload.
  const snapshots: PutSnapshotInput['snapshots'] = atQuota
    ? input.snapshots.map(snapshot => (snapshot.deleted ? withoutPayload(snapshot) : snapshot))
    : input.snapshots

  const results = await Promise.allSettled(
    snapshots.map(async snapshot => {
      const item: VaultItem = {
        account: input.account,
        item: snapshot.itemId,
        // The client's `modified` isn't stored: the driver records the server's own `modifiedAt`
        metadata: {
          iv: '',
          ...(snapshot.deleted ? { deleted: true } : {}),
        },
        // The driver drops a tombstone's content, whether sent or stored. It writes payload-less
        // tombstones only to items it has, answering version 0 for any other.
        ...(snapshot.snapshot ? { snapshot: snapshot.snapshot } : {}),
        // Without heads, the driver removes any stored ones, which belonged to an older snapshot
        ...(snapshot.snapshot && snapshot.heads ? { heads: snapshot.heads } : {}),
      }

      const setResult = await vault.set(item, { baseVersion: snapshot.baseVersion })
      return {
        itemId: snapshot.itemId,
        version: setResult.version,
        storageDelta: setResult.storageDelta,
        conflict: setResult.conflict,
      }
    })
  )

  const completed = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') {
      return [result.value]
    }
    console.error(
      `[snapshotService.persistSnapshots] Failed to persist snapshot for item ${snapshots[index].itemId}:`,
      result.reason,
    )
    return []
  })
  const persistedResults = completed.filter(result => !result.conflict)
  const conflicts = completed.flatMap(({ conflict }) => conflict ?? [])
  logVersionChecks(input.snapshots, conflicts.length)
  const storageDelta = persistedResults.reduce((sum, result) => sum + result.storageDelta, 0)
  if (storageDelta !== 0) {
    // Not in the same transaction as the writes: if this fails, usage drifts low until a recount
    await vault.addStorageUsage({ account: input.account, bytes: storageDelta })
  }
  const persisted = persistedResults.length

  return {
    success: completed.length === input.snapshots.length,
    persisted,
    total: input.snapshots.length,
    results: persistedResults.map(({ itemId, version }) => ({ itemId, version })),
    ...(conflicts.length > 0 ? { conflicts } : {}),
  }
}

/**
 * Logs how many of a request's snapshots had their version checked, and how many of those were refused,
 * for the query under "Version-checked uploads" in docs/sync-design.md, which parses this exact text.
 * Counts only: never add anything about the account or its items.
 */
function logVersionChecks(snapshots: PutSnapshotInput['snapshots'], refused: number): void {
  const checked = snapshots.filter(({ deleted, baseVersion }) => !deleted && baseVersion !== undefined).length
  if (checked === 0) return
  console.info(JSON.stringify({ event: 'snapshotVersionCheck', checked, refused }))
}

function withoutPayload<T extends { snapshot?: unknown; heads?: unknown }>(
  { snapshot: _snapshot, heads: _heads, ...rest }: T,
): Omit<T, 'snapshot' | 'heads'> {
  return rest
}
