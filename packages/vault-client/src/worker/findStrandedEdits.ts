import * as Automerge from '@automerge/automerge/slim'
import { mapWithConcurrency, type ItemId, type ManifestEntry } from '@vault/shared'
import type { KeyProvider } from '../keys/Keyring'
import { SYNC_BATCH_SIZES } from '../shared/syncConfig'
import { checkAlive, isAbortError } from '../utils/abort'
import { createLogger } from '../utils/logger'
import type { AutomergeDocStore } from './docStore'
import { findCoveredHeads } from './findSnapshotsCoveredLocally'
import type { ItemSyncState } from './ItemSyncState'
import { areHeadsEqual } from './utils/automerge'

const log = createLogger('findStrandedEdits')

export interface FindStrandedEditsParams {
  manifest: ManifestEntry[]
  /** Items to leave alone: deleted, quarantined, or with a server snapshot that didn't merge */
  excluded: ReadonlySet<ItemId>
  itemSyncState: Pick<ItemSyncState, 'listWithServerHeads' | 'getServerHeads' | 'isCovered' | 'isPending' | 'isHeld'>
  keys: KeyProvider
  docStore: Pick<AutomergeDocStore, 'findHandle'>
  signal: AbortSignal
  isAlive: () => boolean
}

/**
 * Finds the items whose doc has changes after its server heads but no pending mark, so nothing would
 * push them. Builds before this check could clear an item's mark while its doc was still loading.
 *
 * An item the server's snapshot already covers in full isn't one: those builds could also leave server
 * heads behind changes the device had pulled. Nor is a doc that lacks its server heads, where there's no
 * telling which changes are its own.
 */
export async function findStrandedEdits(params: FindStrandedEditsParams): Promise<ItemId[]> {
  const { excluded, itemSyncState: state, docStore, signal, isAlive } = params
  const entries = new Map(params.manifest.map(entry => [entry.itemId, entry]))
  const isCandidate = (itemId: ItemId) => (
    !excluded.has(itemId) && !entries.get(itemId)?.isDeleted && !state.isPending(itemId) && !state.isHeld(itemId)
  )

  const candidates = state.listWithServerHeads().filter(isCandidate)
  const results = await mapWithConcurrency(candidates, SYNC_BATCH_SIZES.hydrationConcurrency, async itemId => {
    checkAlive(signal, isAlive)
    const handle = await docStore.findHandle(itemId)
    checkAlive(signal, isAlive)
    const doc = handle?.isReady() ? handle.doc() : undefined
    if (!doc || !isCandidate(itemId)) return null
    if (!Automerge.hasHeads(doc, state.getServerHeads(itemId)) || state.isCovered(itemId, doc)) return null
    return await isInServerSnapshot(params, entries.get(itemId)) ? null : itemId
  })
  return results.filter(itemId => itemId !== null)
}

async function isInServerSnapshot(params: FindStrandedEditsParams, entry: ManifestEntry | undefined): Promise<boolean> {
  if (!entry?.heads) return false
  try {
    const covered = await findCoveredHeads(params, entry.itemId, entry.heads)
    return covered !== null && areHeadsEqual(covered.heads, covered.docHeads)
  } catch (error) {
    if (params.signal.aborted || isAbortError(error)) throw error
    // Pushing changes the server has is harmless
    log.debug(`Couldn't check snapshot heads for ${entry.itemId}`, error)
    return false
  }
}
