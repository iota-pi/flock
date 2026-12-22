import { AES_GCM_TAG_BYTES, MAX_INCREMENTAL_MESSAGE_BYTES, type ItemId, type SyncLogMessage } from '@vault/shared'
import type { KeyProvider } from '../keys/Keyring'
import type { AutomergeDocStore } from './docStore'
import type { ItemSyncState } from './ItemSyncState'
import type { LogExchange } from './LogExchange'
import type { OversizedItems } from './OversizedItems'
import type { RecoveryManager } from './RecoveryManager'
import type { SyncSessionState } from './SyncSessionState'
import { areHeadsEqual } from './utils/automerge'
import { compressChange } from './utils/compressChange'
import { SYNC_BATCH_SIZES, SYNC_TIMEOUTS } from '../shared/syncConfig'
import { checkAlive } from '../utils/abort'
import { classifySyncError } from '../utils/errorClassifier'
import { createLogger } from '../utils/logger'

const log = createLogger('ChangeOutbox')

/** Statuses for a request the server refuses as it stands, which sending it again won't change */
const REFUSED_REQUEST_STATUSES = new Set([400, 413, 422])

/** Whether the server refused a push for what it holds, rather than for the session or an outage */
function isRefusedRequest(error: unknown): boolean {
  const { status } = classifySyncError(error)
  return status !== undefined && REFUSED_REQUEST_STATUSES.has(status)
}

/** One item's outgoing rows, and what to record once the server has acknowledged every one */
interface PreparedPush {
  itemId: ItemId
  /** The tick the mark had before the changes were read */
  tick: number | undefined
  heads: string[]
  isDeleted: boolean
  messages: SyncLogMessage[]
}

/** A change too large for a log row, found between these heads */
interface TooLargeChange {
  serverHeads: string[]
  heads: string[]
  /** Its size once compressed */
  size: number
}

export interface LogPushResult {
  itemId: ItemId
  seq: number
}

export interface ChangeOutboxDeps {
  docStore: Pick<AutomergeDocStore, 'readChangesSince' | 'hasDataInStorage' | 'flushToStorage'>
  keys: KeyProvider
  session: SyncSessionState
  /** Each item's server heads and pending mark */
  itemSyncState: Pick<
    ItemSyncState,
    | 'getServerHeads' | 'setServerHeads' | 'save' | 'requestSave' | 'hasUnsaved'
    | 'markPending' | 'clearPending' | 'recordPendingBlocked' | 'getPendingTick' | 'listPending'
    | 'isAwaitingSnapshot'
  >
  /** Sends messages in one `pollLog` and handles the log it reads (see LogExchange) */
  exchange: LogExchange
  /** Quarantines an item with a change too large for the log */
  oversizedItems: Pick<OversizedItems, 'quarantine'>
  /** Quarantines an item whose changes the server refuses */
  recoveryManager: Pick<RecoveryManager, 'quarantine'>
  /**
   * Called once a mark is written, so the session pushes and the unsynced count updates
   */
  onMarked: () => void
  /**
   * Called for each item whose push the server acknowledged in full, before the acknowledgement is
   * saved, so the item owes a snapshot and its dirty flag goes in the same save as its server heads
   */
  onAcknowledged: (itemId: ItemId) => void
  now?: () => number
}

function byteLength(chunks: Uint8Array[]): number {
  return chunks.reduce((total, part) => total + part.byteLength, 0)
}

function concatenate(chunks: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(byteLength(chunks))
  let offset = 0
  for (const part of chunks) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  return joined
}

/** Groups changes, in order, into runs of at most `MAX_INCREMENTAL_MESSAGE_BYTES` */
function groupIntoRows(changes: Uint8Array[]): Uint8Array[] {
  const rows: Uint8Array[][] = []
  let current: Uint8Array[] = []
  let size = 0
  for (const change of changes) {
    if (current.length > 0 && size + change.byteLength > MAX_INCREMENTAL_MESSAGE_BYTES) {
      rows.push(current)
      current = []
      size = 0
    }
    current.push(change)
    size += change.byteLength
  }
  if (current.length > 0) rows.push(current)
  return rows.map(concatenate)
}

/** The length of `size` bytes once encrypted, as base64 */
function encryptedLength(size: number): number {
  return Math.ceil((size + AES_GCM_TAG_BYTES) / 3) * 4
}

function messageChars(messages: SyncLogMessage[]): number {
  return messages.reduce((total, message) => total + message.encryptedMessage.cipher.length, 0)
}

/** Splits rows, in order, into requests the server can append in one transaction */
function packRequests(messages: SyncLogMessage[]): SyncLogMessage[][] {
  const requests: SyncLogMessage[][] = []
  let current: SyncLogMessage[] = []
  let chars = 0
  for (const message of messages) {
    const size = message.encryptedMessage.cipher.length
    const isFull = current.length >= SYNC_BATCH_SIZES.logPushRows || chars + size > SYNC_BATCH_SIZES.logPushChars
    if (current.length > 0 && isFull) {
      requests.push(current)
      current = []
      chars = 0
    }
    current.push(message)
    chars += size
  }
  if (current.length > 0) requests.push(current)
  return requests
}

/**
 * Marks the items that may have changes the server lacks, in their sync records (`ItemSyncState`),
 * and pushes them from the doc. The doc stays the only copy of a change (sync rule 1), so nothing
 * here can lose one: a failure before the server acknowledges a push changes nothing, and the next
 * push reads the same changes again.
 *
 * A pending mark is a hint. A false one costs an empty check at push time.
 */
export class ChangeOutbox {
  /** Items with a change too large for a row, so that it isn't compressed again at every poll to find that out */
  private readonly tooLarge = new Map<ItemId, TooLargeChange>()
  /**
   * Items whose changes the server refused this session, each with the tick of the mark they were
   * pushed for. They're sent again only once the item is marked again, as an edit or a retry does.
   */
  private readonly refused = new Map<ItemId, number | undefined>()

  constructor(private readonly deps: ChangeOutboxDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Records that an item has changes to push, so the edit outlives this session */
  async mark(itemId: ItemId): Promise<void> {
    await this.markAll([itemId])
  }

  /**
   * Gives each item a new mark, keeping when an existing one first had changes waiting
   * (`ItemSyncState.markPending`), and resolves once the marks are stored
   */
  async markAll(itemIds: ItemId[]): Promise<void> {
    if (itemIds.length === 0) return
    await this.deps.itemSyncState.markPending(itemIds)
    this.deps.onMarked()
  }

  /** Whether the server refused the item's changes this session, and the item hasn't been pushed again since */
  isRefused(itemId: ItemId): boolean {
    return this.refused.has(itemId)
  }

  private async clearMark(itemId: ItemId, tick: number | undefined): Promise<void> {
    if (tick === undefined) return
    await this.deps.itemSyncState.clearPending(itemId, tick)
  }

  /**
   * Whether outbound writes wait out a quota deferral (`OutboundQuota`). Polls meanwhile read the log
   * without pushing, so the device still gets other devices' changes.
   */
  private isDeferred(): boolean {
    return this.deps.session.outboundQuota.isDeferred(this.now())
  }

  /** Pushes every item with a pending mark, returning whether a push read the log */
  async pushPending(signal: AbortSignal): Promise<boolean> {
    if (this.isDeferred()) return false
    return this.pushItems(this.deps.itemSyncState.listPending(), signal)
  }

  /**
   * Pushes what the given items have after their server heads, preparing items until the next would
   * overfill a request, so each request carries as many items as one transaction can. Returns
   * whether a push read the log. Throws if a push fails, leaving the rest for the next one.
   *
   * A 429, the account's daily log quota, doesn't throw: it defers every outbound write, pushes and
   * snapshot uploads alike (`OutboundQuota`), and returns, so the poll still reads the log. The marks stay.
   */
  async pushItems(itemIds: ItemId[], signal: AbortSignal): Promise<boolean> {
    if (itemIds.length === 0 || this.isDeferred()) return false
    try {
      return await this.pushItemsOrThrow(itemIds, signal)
    } catch (error) {
      if (signal.aborted || classifySyncError(error).status !== 429) throw error
      log.warn(`The server turned a push away for the log quota; writing again in ${SYNC_TIMEOUTS.outboundQuotaRetry} ms`, error)
      this.deps.session.outboundQuota.defer(this.now())
      // A request before the refused one may have read the log, but reading it again is harmless
      return false
    }
  }

  private async pushItemsOrThrow(itemIds: ItemId[], signal: AbortSignal): Promise<boolean> {
    // One try per push, however many items wait on it, so a full disk costs one failed write a poll
    let saveRetry: Promise<boolean> | undefined
    const retrySave = () => {
      saveRetry ??= this.retrySave()
      return saveRetry
    }

    let exchanged = false
    let batch: PreparedPush[] = []
    let rows = 0
    let chars = 0
    for (const itemId of itemIds) {
      checkAlive(signal, () => !this.deps.session.isShutdown)
      const push = await this.preparePush(itemId, retrySave)
      if (!push) continue
      const pushChars = messageChars(push.messages)
      const isFull = (
        rows + push.messages.length > SYNC_BATCH_SIZES.logPushRows
        || chars + pushChars > SYNC_BATCH_SIZES.logPushChars
      )
      if (batch.length > 0 && isFull) {
        exchanged = await this.sendSettingAsideRefused(batch, signal) || exchanged
        batch = []
        rows = 0
        chars = 0
      }
      batch.push(push)
      rows += push.messages.length
      chars += pushChars
    }
    return await this.sendSettingAsideRefused(batch, signal) || exchanged
  }

  /**
   * Sends the pushes, and if the server refuses the request itself, finds the items it refuses on
   * their own and quarantines those. Otherwise one such item would fail every push for good.
   * Resending what an earlier request stored only repeats changes, which Automerge ignores. Returns
   * whether a push read the log.
   */
  private async sendSettingAsideRefused(prepared: PreparedPush[], signal: AbortSignal): Promise<boolean> {
    try {
      return await this.send(prepared, signal)
    } catch (error) {
      if (!isRefusedRequest(error)) throw error
      if (prepared.length === 1) {
        await this.setAsideRefused(prepared[0], error)
        return false
      }
      // A full request holds dozens of items, so halve it rather than resend them one at a time
      const half = Math.ceil(prepared.length / 2)
      const first = await this.sendSettingAsideRefused(prepared.slice(0, half), signal)
      return await this.sendSettingAsideRefused(prepared.slice(half), signal) || first
    }
  }

  /** Quarantines an item whose rows the server refused, keeping its mark. If that can't be stored, the next push tries again. */
  private async setAsideRefused(push: PreparedPush, cause: unknown): Promise<void> {
    const { itemId, tick, isDeleted } = push
    log.error(`The server refused the log rows of item ${itemId}`, cause)
    if (isDeleted) {
      await this.leaveToTombstone(push)
      return
    }
    try {
      await this.deps.recoveryManager.quarantine(itemId, 'pushRefused', { code: 'pushRefused' })
      this.refused.set(itemId, tick)
    } catch (error) {
      // Not thrown, so that the other items are still pushed
      log.error(`Failed to record the quarantine of item ${itemId}; leaving it to a later poll`, error)
    }
  }

  /**
   * Records that a deleted item owes the server its tombstone, which is all the server needs of it, so
   * nothing is left to push of changes the log can't take
   */
  private async leaveToTombstone(push: Omit<PreparedPush, 'messages'>): Promise<void> {
    // It couldn't be marked dirty
    if (this.deps.session.isShutdown) return
    await this.recordAcknowledged([push])
  }

  /**
   * Reads and encrypts an item's outgoing rows. Returns null when there's nothing to send.
   * `retrySave` saves the item sync records again, for server heads a failed save left unsaved.
   */
  private async preparePush(itemId: ItemId, retrySave: () => Promise<boolean>): Promise<PreparedPush | null> {
    const state = this.deps.itemSyncState
    // Read before the changes, so a mark set after they're read survives the push
    const tick = state.getPendingTick(itemId)
    if (this.refused.has(itemId)) {
      if (this.refused.get(itemId) === tick) return null
      this.refused.delete(itemId)
    }
    const serverHeads = state.getServerHeads(itemId)
    const outgoing = await this.deps.docStore.readChangesSince(itemId, serverHeads)
    if (!outgoing) {
      // A doc that exists but won't load keeps its mark, and so do its unpushed changes
      if (await this.deps.docStore.hasDataInStorage(itemId)) {
        await state.recordPendingBlocked(itemId, 'unloadable')
      } else {
        await this.clearMark(itemId, tick)
      }
      return null
    }

    if (outgoing.changes.length === 0) {
      // Server heads a failed save left unsaved would be lost in a crash, and the mark with them. So
      // would changes a failed flush left out of storage (`recordAcknowledged`). Both are tried again
      // here: the save's own retry may have failed too, and nothing else may write them for good.
      if (await this.areServerHeadsSaved(itemId, retrySave) && await this.isStored(itemId)) {
        await this.clearMark(itemId, tick)
      }
      return null
    }

    const { heads, isDeleted } = outgoing
    const known = this.tooLarge.get(itemId)
    if (known && areHeadsEqual(known.serverHeads, serverHeads) && areHeadsEqual(known.heads, heads)) {
      await this.setAsideTooLarge(itemId, tick, known, isDeleted)
      return null
    }
    const changes = await Promise.all(outgoing.changes.map(compressChange))
    const size = changes.reduce((largest, change) => Math.max(largest, change.byteLength), 0)
    if (size > MAX_INCREMENTAL_MESSAGE_BYTES) {
      const tooLarge = { serverHeads, heads, size }
      this.tooLarge.set(itemId, tooLarge)
      await this.setAsideTooLarge(itemId, tick, tooLarge, isDeleted)
      return null
    }
    this.tooLarge.delete(itemId)

    const messages = await Promise.all(groupIntoRows(changes).map(async row => ({
      itemId,
      encryptedMessage: await this.deps.keys.encryptBytes(row, itemId),
    })))
    return { itemId, tick, heads, isDeleted, messages }
  }

  /**
   * Quarantines an item with a change too large for a row, which leaves it too large for a snapshot too
   * (`MAX_INCREMENTAL_MESSAGE_BYTES`), for the user to recreate it. It keeps its mark. If the
   * quarantine can't be stored, the next push tries again.
   */
  private async setAsideTooLarge(
    itemId: ItemId,
    tick: number | undefined,
    { heads, size }: TooLargeChange,
    isDeleted: boolean,
  ): Promise<void> {
    if (isDeleted) {
      await this.leaveToTombstone({ itemId, tick, heads, isDeleted })
      return
    }
    // Recreating it now would copy an item that may lack what the server's snapshot holds
    if (this.deps.itemSyncState.isAwaitingSnapshot(itemId)) return
    await this.deps.oversizedItems.quarantine(itemId, encryptedLength(size))
  }

  /**
   * Sends the prepared rows and records each item the server acknowledged in full. Returns whether it
   * read the log, which it does unless there was nothing to send.
   */
  private async send(prepared: PreparedPush[], signal: AbortSignal): Promise<boolean> {
    if (prepared.length === 0) return false
    const unacknowledged = new Map(prepared.map(push => [push.itemId, push.messages.length]))
    const pushesByItem = new Map(prepared.map(push => [push.itemId, push]))

    for (const request of packRequests(prepared.flatMap(push => push.messages))) {
      await this.deps.exchange(request, async results => {
        const finished: PreparedPush[] = []
        for (const { itemId } of results) {
          const remaining = (unacknowledged.get(itemId) ?? 0) - 1
          unacknowledged.set(itemId, remaining)
          const push = pushesByItem.get(itemId)
          if (remaining === 0 && push) finished.push(push)
        }
        await this.recordAcknowledged(finished)
      }, signal)
    }

    const unconfirmed = Array.from(unacknowledged.values()).filter(remaining => remaining > 0).length
    if (unconfirmed > 0) {
      throw new Error(`The server didn't acknowledge every row of ${unconfirmed} items`)
    }
    return true
  }

  /** Whether the item's server heads are saved, saving them first if a failed save left them unsaved */
  private async areServerHeadsSaved(itemId: ItemId, retrySave: () => Promise<boolean>): Promise<boolean> {
    const isSaved = () => !this.deps.itemSyncState.hasUnsaved(itemId, 'serverHeads')
    return isSaved() || (await retrySave() && isSaved())
  }

  /** Saves the item sync records, and returns whether the save succeeded */
  private async retrySave(): Promise<boolean> {
    try {
      await this.deps.itemSyncState.save()
      return true
    } catch (error) {
      log.warn('Failed to save server heads; keeping their pending marks', error)
      return false
    }
  }

  /** Writes the item's doc to storage if it isn't there yet, and returns whether it's stored */
  private async isStored(itemId: ItemId): Promise<boolean> {
    try {
      await this.deps.docStore.flushToStorage([itemId])
      return true
    } catch (error) {
      log.error(`Failed to store the doc of item ${itemId}; keeping its pending mark`, error)
      return false
    }
  }

  /**
   * Records each item's new server heads and marks it dirty, so its snapshot is uploaded, and
   * saves both in one transaction, before the marks clear: a crash between the two resends rather
   * than forgets. The docs are stored first, since the push read them in memory, and once the marks
   * clear and the log cursor passes the rows, nothing would bring the changes back to this device.
   *
   * If either write fails the marks stay, and the save is retried. The next push finds nothing to send,
   * saves the heads and stores the doc again if they still aren't, and keeps the mark until both are
   * (`preparePush`). The item stays queued for its snapshot in this session. Should the device crash
   * first, the log cursor hasn't passed the rows (`SyncLogPuller`), so it reads them back.
   */
  private async recordAcknowledged(pushes: Omit<PreparedPush, 'messages'>[]): Promise<void> {
    if (pushes.length === 0) return
    for (const { itemId, heads } of pushes) {
      this.deps.itemSyncState.setServerHeads(itemId, heads)
      this.deps.onAcknowledged(itemId)
    }
    try {
      await this.deps.docStore.flushToStorage(pushes.map(push => push.itemId))
      await this.deps.itemSyncState.save()
    } catch (error) {
      log.error('Failed to store acknowledged docs or their server heads; keeping the pending marks', error)
      this.deps.itemSyncState.requestSave()
      return
    }
    for (const { itemId, tick } of pushes) {
      await this.clearMark(itemId, tick)
    }
  }
}
