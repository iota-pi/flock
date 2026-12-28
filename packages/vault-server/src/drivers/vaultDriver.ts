import type { z } from 'zod'

import type {
  ItemId,
  KdfParams,
  ManifestEntry,
  SyncLogEntry,
  SyncLogMessage,
  VaultSessionRecordSchema,
  VaultAccountSchema,
  VaultAccountWithAuthSchema,
  VaultItemSchema,
} from '@vault/shared'
import type { LoginAttemptReservation } from '../loginThrottle'
import type { SignupReservation } from '../signupThrottle'

export type VaultSessionRecord = z.infer<typeof VaultSessionRecordSchema>
export type VaultAccount = z.infer<typeof VaultAccountSchema>
export type VaultAccountWithAuth = z.infer<typeof VaultAccountWithAuthSchema>
export type VaultItem = z.infer<typeof VaultItemSchema>
/** An item as `fetchByIds` returns it, with any snapshot ciphertext as base64 */
export type FetchedVaultItem = Omit<VaultItem, 'snapshot'> & {
  snapshot?: Omit<NonNullable<VaultItem['snapshot']>, 'cipher'> & { cipher?: string }
}
/** An account record as stored, before its credentials are checked (see authentication.ts) */
export type StoredAccount = VaultAccount & {
  /** Hashes of the account's login device tokens, earliest first (see loginDevices.ts) */
  loginDevices?: string[]
}

export interface BaseData {
  account: string,
}

export interface AuthData extends BaseData {
  session: string,
}

export interface AddSessionParams extends AuthData {
  expiry: number,
  device?: string,
  expectedAuthToken: string,
}

export type UpdateAccountDataParams = BaseData & {
  sessions?: VaultSessionRecord[],
  keyring?: string,
  authToken?: string,
  salt?: string,
  saltVersion?: number,
  kdf?: KdfParams,
  /** Replaces the account's login devices (see loginDevices.ts) */
  loginDevices?: string[],
  keyringVersion?: number,
  expectedKeyringVersion?: number,
  /**
   * The stored auth token hash the caller checked the password against. Give it with every write that
   * needed the password, so that one a password change got ahead of is refused.
   */
  expectedAuthToken?: string,
  /** Marks the account as being deleted, which stops it logging in (see `authenticateLogin`) */
  deletingSince?: number,
  /** App fields to delete from the account record, such as a sparse index's key */
  remove?: string[],
}

/** How one stored item is encoded, for checking whether an account's data needs migrating */
export interface ItemFormatSummary {
  itemId: ItemId
  deleted: boolean
  hasSnapshot: boolean
  /** The ciphertext format of the snapshot (undefined for snapshots from before formats existed) */
  snapshotFormat?: number
  /** The key version the snapshot is encrypted with (undefined for snapshots from before versions, which mean '1') */
  snapshotKver?: string
  /** Whether the item still carries a pre-Automerge `cipher` payload */
  hasCipher: boolean
}

export interface AppendLogInput {
  account: string
  messages: SyncLogMessage[]
  /**
   * Most bytes of messages the account may append per UTC day. A push that would pass it throws
   * `QuotaExceededError` and appends nothing.
   */
  maxBytesPerDay?: number
}

/** Where a message landed in the account's log */
export interface LogPushResult {
  itemId: ItemId
  seq: number
}

/** The stored snapshot that an upload was refused for, as the manifest lists it */
export type SnapshotConflict = Omit<ManifestEntry, 'isDeleted'>

/** What writing an item did */
export interface SetItemResult {
  /**
   * The version the write gave the item, or 0 when nothing was written: a refused write (see
   * `conflict`), or a tombstone without a payload for an item the server doesn't have, which only an
   * existing item may take
   */
  version: number
  /** How many bytes the write added to the account's stored items (negative when it shrank them) */
  storageDelta: number
  /** Set when nothing was written because the stored version is newer than the `baseVersion` given */
  conflict?: SnapshotConflict
}

export interface SetItemOptions {
  /**
   * The version of the item that the writer has merged (0 for none). When given, a newer stored
   * version is left alone and returned as a `conflict`. Deletes ignore it, as does a deleted item,
   * which takes a late write as it always does.
   */
  baseVersion?: number
}

export interface ReadLogInput {
  account: string
  /** Returns rows strictly after this seq */
  after: number
}

export interface SyncLogPage {
  entries: SyncLogEntry[]
  /** The log has more rows to read at once. Never set with `truncated`, or clients would re-poll in a tight loop. */
  hasMore: boolean
  /**
   * Set when the page stops before a missing row that may only not be visible yet. The log has later
   * rows, so this isn't its end, but reading again only helps after a while.
   */
  truncated?: true
}

/** What one round of deleting an account's rows did */
export interface DeleteBatchResult {
  deleted: number
  /** Whether the account has no rows left in the table */
  done: boolean
}

/**
 * The storage the vault's routers and services run on. Setting a driver up (connecting, creating
 * tables) is up to each implementation.
 */
export interface VaultDriver {
  /**
   * Creates an account record with no sessions. Returns false when the account already exists.
   */
  createAccount(data: VaultAccount): Promise<boolean>

  /**
   * Reads the account record with a strongly consistent read, or undefined when there is none.
   * Callers check credentials against it with `authenticateLogin` or `authenticateSession`.
   */
  getAccountRecord(data: BaseData): Promise<StoredAccount | undefined>

  /**
   * Counts a login attempt against an account ID before its password is checked, unless the ID is
   * locked, with one conditional write. Returns the reservation, or undefined when the ID is locked
   * and nothing was counted. IDs with no account are counted too, so that they lock as real ones do.
   */
  reserveLoginAttempt(data: BaseData): Promise<LoginAttemptReservation | undefined>

  /** Uncounts a reserved attempt whose password was right */
  releaseLoginAttempt(data: BaseData & LoginAttemptReservation): Promise<void>

  /**
   * Counts a sign-up against a network's row for the window (see signupThrottle.ts), unless the
   * window has used up its sign-ups, with one conditional write. Returns false when it has, and
   * nothing was counted.
   */
  reserveSignup(data: SignupReservation): Promise<boolean>

  /** Forgets one of the account's login devices (see loginDevices.ts). Does nothing if it isn't one. */
  removeLoginDevice(data: BaseData & { device: string }): Promise<void>

  /**
   * Updates the given account fields, leaving the others as they are. Apps can store their own
   * fields on the account record by passing them via `TExtra`. Throws `AuthenticationError` when
   * the account doesn't exist, or `expectedAuthToken` is given and doesn't match, and
   * `VersionConflictError` when `expectedKeyringVersion` is given and doesn't match.
   */
  updateAccountData<TExtra extends object = Record<never, never>>(
    data: UpdateAccountDataParams & Partial<TExtra>,
  ): Promise<void>

  /**
   * Adds a session to an account, keeping its other active sessions (called on login). `device` is
   * the hash of the logging-in device's token, which is added to the account's login devices.
   * Throws `AuthenticationError`, adding nothing, when the stored auth token hash is no longer the
   * one the login was checked against (`expectedAuthToken`), or the account is being deleted.
   */
  addSession(data: AddSessionParams): Promise<void>

  /** Extends a session's expiry (called on authenticated requests) */
  extendSession(data: AuthData): Promise<void>

  /** Ends a session (called on logout). Does nothing if it isn't one of the account's. */
  removeSession(data: AuthData): Promise<void>

  /** Raises the account's data version. Never lowers it. */
  raiseDataVersion(data: BaseData & { dataVersion: number }): Promise<void>

  /** Describes how each of the account's items is stored, without loading their payloads */
  listItemFormats(data: BaseData): Promise<ItemFormatSummary[]>

  /** Writes an item. Callers add its `storageDelta` to the account's usage with `addStorageUsage`. */
  set(item: VaultItem, options?: SetItemOptions): Promise<SetItemResult>

  /** Adds `bytes` (which may be negative) to the account's `storageBytes` */
  addStorageUsage(data: BaseData & { bytes: number }): Promise<void>

  /**
   * Counts how many bytes the account's items take up and stores that as its `storageBytes`,
   * correcting any drift. It reads every item, so it's for migrations, not requests.
   */
  recountStorageUsage(data: BaseData): Promise<number>

  /** Lists every item the account has, deleted ones included, without their payloads */
  fetchManifest(data: BaseData): Promise<ManifestEntry[]>

  /** Loads the given items. Items that don't exist are left out. */
  fetchByIds(data: BaseData & { itemIds: ItemId[] }): Promise<FetchedVaultItem[]>

  /**
   * Appends messages to the account's log, in order, and reports each one's seq. Seqs are contiguous
   * and commit in order. A push is one transaction, so it commits whole or not at all, and one too
   * big for that throws `PushTooLargeError`. A client may resend a push whose response it never got,
   * which only delivers the changes twice.
   */
  appendLog(input: AppendLogInput): Promise<LogPushResult[]>

  /**
   * Returns the account's rows after a seq, oldest first, in one strongly consistent page. A page
   * never passes a gap whose next row is under `FRESH_LOG_GAP_MS` old: it ends there, `truncated`.
   * Rows missing before an older one have expired or been lost, so the page goes on past them.
   */
  readLog(input: ReadLogInput): Promise<SyncLogPage>

  /**
   * Hard-deletes up to `limit` of the account's items, only for deleting the account: anywhere else,
   * a missing item would be re-uploaded by manifest sync (see docs/sync-design.md).
   */
  deleteItems(data: BaseData & { limit: number }): Promise<DeleteBatchResult>

  /** Deletes up to `limit` of the account's log rows, its head row included, for deleting the account */
  deleteSyncLog(data: BaseData & { limit: number }): Promise<DeleteBatchResult>

  /** Deletes the account record. Does nothing if there isn't one. */
  deleteAccount(data: BaseData): Promise<void>
}
