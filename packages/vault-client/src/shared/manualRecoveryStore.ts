import { runStorageOperation } from '../utils/storageManager'
import { KeyedAsyncMutex } from '../utils/AsyncMutex'
import { type ItemId, MAX_ITEM_SIZE_KB } from '@vault/shared'
import { clearAccountStore, createAccountStore } from './createAccountStore'

const STORE_NAME = 'manual-recovery-items'

const MANUAL_RECOVERY_KINDS = [
  'pullDecryption',
  'snapshotDecryption',
  'oversized',
  'snapshotFailure',
  'pushRefused',
  'localDecryption',
  'missingChanges',
  'unknown',
] as const
export type ManualRecoveryKind = typeof MANUAL_RECOVERY_KINDS[number]

export type ManualRecoveryStage = 'build' | 'upload'

/**
 * Why an item was quarantined, from a fixed set holding only codes and numbers. The store is unsealed
 * (docs/local-encryption.md), so it never holds free text: an error message can quote decrypted content.
 */
export type ManualRecoveryDetail =
  | { code: 'decryptionFailed' }
  /** Of a `localDecryption` entry: this device has a readable copy again, but couldn't get all of the server's */
  | { code: 'serverCopyUnavailable' }
  | { code: 'hydrationFailed' }
  | { code: 'oversized'; sizeKb: number }
  | { code: 'snapshotFailed'; stage: ManualRecoveryStage }
  | { code: 'pushRefused' }
  | { code: 'waitingForChanges' }
  | { code: 'changesWontApply' }
  | { code: 'unspecified' }

export type ManualRecoveryEntry = {
  /** The item's ID, which the entry is stored under */
  id: string
  itemId: ItemId
  /** Display text built from `detail` when the entry is read; it isn't stored */
  reason: string
  detail: ManualRecoveryDetail
  kind: ManualRecoveryKind
  createdAt: number
  /**
   * The server-assigned version that failed (e.g. a snapshot that couldn't be decrypted). Manifest sync
   * re-fetches the item only once the server has a newer version. Entries stored before this existed lack it.
   */
  serverVersion?: number
}

type PersistedManualRecoveryEntry = Omit<ManualRecoveryEntry, 'reason'>

/**
 * Entries persisted before `kind`, `detail` or `serverVersion` existed may lack them (or hold garbage).
 * Those from before 2026-11-15 held a free-text `reason` instead, which the migration app rewrites.
 */
type StoredManualRecoveryEntry = Pick<ManualRecoveryEntry, 'id' | 'itemId' | 'createdAt'> & {
  detail?: unknown
  kind?: unknown
  serverVersion?: unknown
}

const entryMutex = new KeyedAsyncMutex<string>()

function entryLockKey(accountId: string, itemId: string): string {
  return `${accountId}:${itemId}`
}

function isManualRecoveryKind(value: unknown): value is ManualRecoveryKind {
  return typeof value === 'string' && (MANUAL_RECOVERY_KINDS as readonly string[]).includes(value)
}

function isValidServerVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isStage(value: unknown): value is ManualRecoveryStage {
  return value === 'build' || value === 'upload'
}

const UNSPECIFIED_DETAIL: ManualRecoveryDetail = { code: 'unspecified' }

/**
 * Rebuilds a detail from only the fields its code allows, so nothing else stored alongside it survives.
 * Anything unrecognised becomes `unspecified`, including codes only older builds wrote.
 */
export function sanitizeManualRecoveryDetail(value: unknown): ManualRecoveryDetail {
  if (!value || typeof value !== 'object') return UNSPECIFIED_DETAIL
  const detail = value as Record<string, unknown>
  switch (detail.code) {
    case 'decryptionFailed':
    case 'serverCopyUnavailable':
    case 'hydrationFailed':
    case 'pushRefused':
    case 'waitingForChanges':
    case 'changesWontApply':
    case 'unspecified':
      return { code: detail.code }
    case 'oversized':
      return isNonNegativeInteger(detail.sizeKb) ? { code: 'oversized', sizeKb: detail.sizeKb } : UNSPECIFIED_DETAIL
    case 'snapshotFailed':
      return isStage(detail.stage) ? { code: 'snapshotFailed', stage: detail.stage } : UNSPECIFIED_DETAIL
    default:
      return UNSPECIFIED_DETAIL
  }
}

export function describeManualRecoveryDetail(detail: ManualRecoveryDetail): string {
  switch (detail.code) {
    case 'decryptionFailed':
      return 'Automated recovery is unavailable for this revision'
    case 'serverCopyUnavailable':
      return 'This device has a readable copy again, but the server\'s copy could not be fully downloaded. '
        + 'This device\'s copy may be missing changes.'
    case 'hydrationFailed':
      return 'The item\'s snapshot from the server repeatedly failed to load'
    case 'oversized':
      return `Snapshot size (${detail.sizeKb} KB) exceeds ${MAX_ITEM_SIZE_KB} KB limit. `
        + 'Recreating the item with fresh history is required to resume sync.'
    case 'snapshotFailed':
      return `Snapshot ${detail.stage} failed repeatedly. Changes are stored locally only.`
    case 'pushRefused':
      return 'The server refused this item\'s changes, so they are stored on this device only. '
        + 'Flock tries again when you edit the item or restart the app.'
    case 'waitingForChanges':
      return 'Waiting for changes from another device'
    case 'changesWontApply':
      return 'Changes from another device repeatedly failed to apply'
    case 'unspecified':
      return 'Auto-recovery exhausted all options.'
  }
}

function normalizeManualRecoveryEntry(value: unknown): ManualRecoveryEntry | null {
  if (!value || typeof value !== 'object') return null
  const stored = value as StoredManualRecoveryEntry
  if (
    typeof stored.id !== 'string'
    || typeof stored.itemId !== 'string'
    || typeof stored.createdAt !== 'number'
  ) {
    return null
  }
  const kind = isManualRecoveryKind(stored.kind) ? stored.kind : 'unknown'
  const detail = sanitizeManualRecoveryDetail(stored.detail)
  return {
    id: stored.id,
    itemId: stored.itemId as ItemId,
    reason: describeManualRecoveryDetail(detail),
    detail,
    kind,
    createdAt: stored.createdAt,
    ...(isValidServerVersion(stored.serverVersion) ? { serverVersion: stored.serverVersion } : {}),
  }
}

function toPersisted(entry: ManualRecoveryEntry): PersistedManualRecoveryEntry {
  const { reason: _reason, ...persisted } = entry
  return persisted
}

function maxDefined(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return Math.max(left, right)
}

function kindRank(kind: ManualRecoveryKind): number {
  if (kind === 'pullDecryption') return 0
  if (kind === 'oversized') return 2
  // The local document can't be read at all, which no other problem with it overrides
  if (kind === 'localDecryption') return 3
  return 1
}

function getManualRecoveryStorage(accountId: string) {
  return createAccountStore(STORE_NAME, accountId)
}

function compareEntries(left: ManualRecoveryEntry, right: ManualRecoveryEntry): number {
  if (left.createdAt !== right.createdAt) {
    return right.createdAt - left.createdAt
  }

  return left.id.localeCompare(right.id)
}

/** Every entry, newest first. Callers rely on seeing them all to tell which items are quarantined. */
export async function readManualRecoveryEntries(accountId: string): Promise<ManualRecoveryEntry[]> {
  if (!accountId) return []
  const entries: ManualRecoveryEntry[] = []
  await getManualRecoveryStorage(accountId).iterate<unknown, void>(raw => {
    const entry = normalizeManualRecoveryEntry(raw)
    if (entry) entries.push(entry)
  })
  return entries.sort(compareEntries)
}

export async function readManualRecoveryCount(accountId: string): Promise<number> {
  if (!accountId) return 0
  const storage = getManualRecoveryStorage(accountId)
  return storage.length()
}

function sameDetail(left: ManualRecoveryDetail, right: ManualRecoveryDetail): boolean {
  // Both come from `sanitizeManualRecoveryDetail`, which builds their keys in the same order
  return JSON.stringify(left) === JSON.stringify(right)
}

export interface UpsertManualRecoveryResult {
  entry: ManualRecoveryEntry
  /** False when the store already held this entry, so nothing was written */
  changed: boolean
}

/**
 * Records an item's quarantine, keeping the stronger kind and the newest failed server version. Failures
 * are reported again on every poll, so a report that changes nothing (same kind, detail and failed
 * version) writes nothing and leaves the entry's `createdAt` alone.
 */
export async function upsertManualRecoveryEntry(
  accountId: string,
  input: {
    itemId: ItemId
    detail: ManualRecoveryDetail
    kind: ManualRecoveryKind
    serverVersion?: number
  }
): Promise<UpsertManualRecoveryResult> {
  if (!accountId) throw new Error('accountId is required')
  const storage = getManualRecoveryStorage(accountId)
  return entryMutex.runExclusive(entryLockKey(accountId, input.itemId), async () => {
    const existing = normalizeManualRecoveryEntry(await storage.getItem<unknown>(input.itemId))
    // A failure of an older version than the one recorded, such as from a stale read, says nothing about
    // that one, whose kind has to stay with it
    if (existing?.serverVersion !== undefined && (input.serverVersion ?? Infinity) < existing.serverVersion) {
      return { entry: existing, changed: false }
    }
    // Keep the newest failed server version across kinds, so manifest sync keeps waiting for a newer one
    const serverVersion = maxDefined(input.serverVersion, existing?.serverVersion)
    // A weaker quarantine must not replace a stronger one (e.g. oversized)
    if (existing && kindRank(input.kind) < kindRank(existing.kind)) {
      if (serverVersion === existing.serverVersion) return { entry: existing, changed: false }
      const updated: ManualRecoveryEntry = { ...existing, serverVersion }
      await runStorageOperation(() => storage.setItem(updated.id, toPersisted(updated)))
      return { entry: updated, changed: true }
    }

    // Sanitised here too, since callers' types don't stop a detail built from untyped data
    const detail = sanitizeManualRecoveryDetail(input.detail)
    if (
      existing
      && existing.kind === input.kind
      && existing.serverVersion === serverVersion
      && sameDetail(existing.detail, detail)
    ) {
      return { entry: existing, changed: false }
    }

    const entry: ManualRecoveryEntry = {
      id: input.itemId,
      itemId: input.itemId,
      reason: describeManualRecoveryDetail(detail),
      detail,
      kind: input.kind,
      createdAt: Date.now(),
      ...(serverVersion !== undefined ? { serverVersion } : {}),
    }
    await runStorageOperation(() => storage.setItem(entry.id, toPersisted(entry)))
    return { entry, changed: true }
  })
}

/** Which entries a removal applies to: those of the given kinds, or those the predicate accepts */
export type ManualRecoveryMatch =
  | ReadonlySet<ManualRecoveryKind>
  | ((entry: Pick<ManualRecoveryEntry, 'kind' | 'detail'>) => boolean)

/**
 * Whether the entry quarantines the server's copy of an item (a snapshot that didn't decrypt, or kept
 * failing to hydrate), which a later fetch of that copy that merges shows was transient
 */
export function isServerCopyQuarantine(entry: Pick<ManualRecoveryEntry, 'kind' | 'detail'>): boolean {
  return entry.kind === 'snapshotDecryption' || entry.detail.code === 'hydrationFailed'
}

export async function removeManualRecoveryEntryIfMatches(
  accountId: string,
  itemId: ItemId,
  match: ManualRecoveryMatch,
): Promise<boolean> {
  if (!accountId) return false
  const matches = typeof match === 'function' ? match : (entry: Pick<ManualRecoveryEntry, 'kind'>) => match.has(entry.kind)
  const storage = getManualRecoveryStorage(accountId)
  return entryMutex.runExclusive(entryLockKey(accountId, itemId), async () => {
    const existing = normalizeManualRecoveryEntry(await storage.getItem<unknown>(itemId))
    if (!existing || !matches(existing)) return false
    await runStorageOperation(() => storage.removeItem(itemId))
    return true
  })
}

export async function removeManualRecoveryEntryByItemId(accountId: string, itemId: ItemId): Promise<void> {
  if (!accountId) return
  const storage = getManualRecoveryStorage(accountId)
  await entryMutex.runExclusive(entryLockKey(accountId, itemId), () => (
    runStorageOperation(() => storage.removeItem(itemId))
  ))
}

export async function clearManualRecoveryEntries(accountId: string): Promise<void> {
  await clearAccountStore(STORE_NAME, accountId)
}
