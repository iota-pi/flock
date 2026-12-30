import * as Automerge from '@automerge/automerge/slim'
import type { ItemId } from '@vault/shared'
import type { VaultDoc, VaultMetadata } from '../../shared/types'
import type { DocCodec } from '../domain'
import { NoStoredChangesError, type LocalDocHandle, type LocalDocs } from '../LocalDocs'
import { toDocumentIdFromItemId, areHeadsEqual } from '../utils/automerge'
import { KeyedAsyncMutex } from '../../utils/AsyncMutex'
import { SYNC_TIMEOUTS } from '../../shared/syncConfig'
import { createLogger } from '../../utils/logger'
import { checkAlive, withTimeout } from '../../utils/abort'

const log = createLogger('AutomergeDocStore')

/** The contents of an item's Automerge doc as stored, before the codec decodes them */
export type StoredDoc = Record<string, unknown>

export interface HydrateDocumentResult {
  hasLocalChanges: boolean
  incomingHeads: string[]
  isDeleted?: boolean
}

/** The doc's heads either side of applying log changes. `headsBefore` is null when they can't be known. */
export interface AppliedHeads {
  headsBefore: string[] | null
  headsAfter: string[]
}

export type ApplyIncomingResult =
  | { status: 'applied'; addedChanges: boolean }
  /** Nothing was stored for an unloaded doc. A loaded doc keeps the changes in its own queue. */
  | { status: 'missingDeps' }

export type ChangeDocumentOptions = {
  createIfMissing?: boolean
  knownToExist?: boolean
}

export type AutomergeIndexDocument = {
  accountId?: string
  itemIds?: ItemId[]
  tombstoneIds?: ItemId[]
  metadata?: VaultMetadata
  lastManifestSyncTime?: number
}

/**
 * Decodes a document snapshot with the app's codec, filling in a missing `id`.
 * Returns null for empty documents.
 */
export function normalizeItemSnapshot(
  itemId: ItemId,
  snapshot: StoredDoc | null,
  codec: DocCodec,
): VaultDoc | null {
  if (!snapshot || Object.keys(snapshot).length === 0) {
    return null
  }

  const hasId = typeof snapshot.id === 'string' && snapshot.id.length > 0
  return codec.decode(itemId, { ...snapshot, id: hasId ? snapshot.id : itemId })
}

export interface ItemLockCoordinator {
  withItemLock<T>(itemId: ItemId, fn: () => Promise<T>): Promise<T>
}

export interface DocStorageChecker {
  has(key: string[]): Promise<boolean>
}

export interface AutomergeDocStoreOptions {
  docs: Pick<LocalDocs, 'get' | 'find' | 'import' | 'flush'>
  storageAdapter: DocStorageChecker
  codec: DocCodec
  /** Called when an indexed item turns out to have no local data, which only the server can restore */
  onLocalDataMissing: (itemId: ItemId) => void
}

export class AutomergeDocStore implements ItemLockCoordinator {
  private itemMutex = new KeyedAsyncMutex<ItemId>()
  private isShutdown = false
  public readonly codec: DocCodec

  constructor(private readonly deps: AutomergeDocStoreOptions) {
    this.codec = deps.codec
  }

  async withItemLock<T>(itemId: ItemId, fn: () => Promise<T>): Promise<T> {
    return this.itemMutex.runExclusive(itemId, fn)
  }

  async hasDataInStorage(itemId: ItemId): Promise<boolean> {
    checkAlive(null, !this.isShutdown, 'Doc store is shut down')
    return this.deps.storageAdapter.has([toDocumentIdFromItemId(itemId)])
  }

  /**
   * Writes the changes to these items' loaded docs to storage, which nothing else does before shutdown.
   * Throws if any save fails, leaving its changes in memory for the next.
   */
  async flushToStorage(itemIds: ItemId[]): Promise<void> {
    if (itemIds.length === 0) return
    await this.deps.docs.flush(itemIds.map(toDocumentIdFromItemId))
  }

  /** Finds the item's doc once any operation on the item has finished, or nothing if it can't be loaded */
  async findHandle(
    itemId: ItemId,
    options: Pick<ChangeDocumentOptions, 'knownToExist'> = {},
  ): Promise<LocalDocHandle | undefined> {
    await this.itemMutex.waitForIdle(itemId)
    return this.findHandleInternal(itemId, options)
  }

  private async findHandleInternal(
    itemId: ItemId,
    options: Pick<ChangeDocumentOptions, 'knownToExist'> = {},
  ): Promise<LocalDocHandle | undefined> {
    try {
      return await this.findStoredHandle(itemId, options)
    } catch (error) {
      log.warn(`Failed to load ${itemId}:`, error)
      return undefined
    }
  }

  /**
   * Finds the item's doc, or nothing if it has none, and throws if it can't be read. That happens at once,
   * so the timeout is only for storage that never answers. The load carries on, and a later lookup finds it.
   */
  private async findStoredHandle(
    itemId: ItemId,
    options: Pick<ChangeDocumentOptions, 'knownToExist'>,
  ): Promise<LocalDocHandle | undefined> {
    const documentId = toDocumentIdFromItemId(itemId)
    const loaded = this.deps.docs.get(documentId)
    if (loaded) return loaded
    try {
      return await withTimeout(SYNC_TIMEOUTS.docStoreLookup, signal => this.deps.docs.find(documentId, { signal }))
    } catch (error) {
      if (!(error instanceof NoStoredChangesError)) throw error
      await this.reportIfLocalDataMissing(itemId, options)
      return undefined
    }
  }

  /** A known item with no data has to come from the server again */
  private async reportIfLocalDataMissing(
    itemId: ItemId,
    options: Pick<ChangeDocumentOptions, 'knownToExist'>,
  ): Promise<void> {
    if (!options.knownToExist) return
    try {
      if (!await this.hasDataInStorage(itemId)) {
        this.deps.onLocalDataMissing(itemId)
      }
    } catch (error) {
      log.warn(`Failed to check storage for ${itemId}:`, error)
    }
  }

  async readItemSnapshot(itemId: ItemId): Promise<StoredDoc | null> {
    return (await this.findHandle(itemId))?.doc() ?? null
  }

  /** Edits the item's doc, returning whether it could */
  async changeDocument(
    itemId: ItemId,
    change: (draft: StoredDoc) => void,
    options: ChangeDocumentOptions = {},
  ): Promise<boolean> {
    try {
      if (options.createIfMissing) {
        return await this.withItemLock(itemId, () => this.changeOrCreate(itemId, change, options))
      }
      const handle = await this.findHandle(itemId, options)
      handle?.change(change)
      return !!handle
    } catch (error) {
      log.warn(`Failed to change document for ${itemId}:`, error)
      return false
    }
  }

  /** Creates a doc only once storage confirms that the item has none (sync rule 2) */
  private async changeOrCreate(
    itemId: ItemId,
    change: (draft: StoredDoc) => void,
    options: ChangeDocumentOptions,
  ): Promise<boolean> {
    const handle = await this.findHandleInternal(itemId, options)
    if (handle) {
      handle.change(change)
      return true
    }
    // A failed check throws, so nothing is created then either
    if (options.knownToExist || await this.hasDataInStorage(itemId)) {
      log.error(`Refusing to create ${itemId}, which exists but couldn't be loaded`)
      return false
    }
    const created = Automerge.change(Automerge.init<StoredDoc>(), change)
    // A doc with no history isn't stored, and mustn't be mistaken for one that is
    if (Automerge.getHeads(created).length > 0) {
      this.deps.docs.import(toDocumentIdFromItemId(itemId), created)
    }
    return true
  }

  decodeSnapshot(itemId: ItemId, snapshot: StoredDoc | null): VaultDoc | null {
    return normalizeItemSnapshot(itemId, snapshot, this.codec)
  }

  async getAutomergeItem(itemId: ItemId): Promise<VaultDoc | null> {
    const snapshot = await this.readItemSnapshot(itemId)
    return this.decodeSnapshot(itemId, snapshot)
  }

  async hydrateAutomergeDocumentBinary(
    itemId: ItemId,
    binary: Uint8Array,
    options: Pick<ChangeDocumentOptions, 'knownToExist'> = {},
  ): Promise<HydrateDocumentResult> {
    if (!(binary instanceof Uint8Array) || binary.byteLength === 0) {
      return { hasLocalChanges: false, incomingHeads: [] }
    }

    return this.withItemLock(itemId, () => this.hydrateWithLock(itemId, Automerge.load<StoredDoc>(binary), options))
  }

  /** Merges a doc into the item's, or adds it if the item has none. Throws if the item's can't be read. */
  private async hydrateWithLock(
    itemId: ItemId,
    incoming: Automerge.Doc<StoredDoc>,
    options: Pick<ChangeDocumentOptions, 'knownToExist'>,
  ): Promise<HydrateDocumentResult> {
    const incomingHeads = Automerge.getHeads(incoming)
    const existing = await this.findStoredHandle(itemId, options)
    // As above, a doc with no history isn't one
    if (!existing && incomingHeads.length === 0) return { hasLocalChanges: false, incomingHeads }
    const doc = this.deps.docs.import(toDocumentIdFromItemId(itemId), incoming).doc()
    return {
      hasLocalChanges: !areHeadsEqual(Automerge.getHeads(doc), incomingHeads),
      incomingHeads,
      isDeleted: doc.deleted === true || undefined,
    }
  }

  /**
   * Applies a run of Automerge change chunks from the log. `bytes` must have passed decryption:
   * `loadIncremental` applies what it can of damaged bytes rather than throwing. `onApplied` runs in
   * the same synchronous section as the change to a loaded doc, so no edit can land between them.
   */
  async applyIncomingChanges(
    itemId: ItemId,
    bytes: Uint8Array,
    onApplied: (heads: AppliedHeads) => void,
  ): Promise<ApplyIncomingResult> {
    return this.withItemLock(itemId, async () => {
      const handle = await this.findHandleInternal(itemId)
      if (handle) {
        return this.applyToLoadedDoc(handle, bytes, onApplied)
      }

      // `Automerge.load` throws on a partial incremental, so the changes go through an empty doc
      const incoming = Automerge.loadIncremental(Automerge.init<StoredDoc>(), bytes)
      if (Automerge.getMissingDeps(incoming, []).length > 0) {
        return { status: 'missingDeps' }
      }
      // Looks again, and throws if the doc is there but can't be read (sync rule 2)
      const hydrated = await this.hydrateWithLock(itemId, incoming, {})
      onApplied({ headsBefore: hydrated.hasLocalChanges ? null : [], headsAfter: hydrated.incomingHeads })
      return { status: 'applied', addedChanges: true }
    })
  }

  private applyToLoadedDoc(
    handle: LocalDocHandle,
    bytes: Uint8Array,
    onApplied: (heads: AppliedHeads) => void,
  ): ApplyIncomingResult {
    let headsBefore: string[] = []
    handle.update(doc => {
      headsBefore = Automerge.getHeads(doc)
      return Automerge.loadIncremental(doc, bytes)
    })
    const doc = handle.doc()
    const headsAfter = Automerge.getHeads(doc)
    onApplied({ headsBefore, headsAfter })
    return Automerge.getMissingDeps(doc, []).length > 0
      ? { status: 'missingDeps' }
      : { status: 'applied', addedChanges: !areHeadsEqual(headsBefore, headsAfter) }
  }

  /**
   * What the doc has after `serverHeads`, with the heads it was read at. Heads the doc lacks would
   * return its whole history anyway, so they count as empty. `isDeleted` says whether the doc is a
   * tombstone. Returns null when the doc can't be loaded.
   */
  async readChangesSince(
    itemId: ItemId,
    serverHeads: string[],
  ): Promise<{ changes: Uint8Array[]; heads: string[]; isDeleted: boolean } | null> {
    return this.withItemLock(itemId, async () => {
      const doc = (await this.findHandleInternal(itemId))?.doc()
      if (!doc) return null
      const heads = Automerge.getHeads(doc)
      const isDeleted = doc.deleted === true
      if (areHeadsEqual(heads, serverHeads)) return { changes: [], heads, isDeleted }
      const since = Automerge.hasHeads(doc, serverHeads) ? serverHeads : []
      return { changes: Automerge.getChangesSince(doc, since), heads, isDeleted }
    })
  }

  /** The item's doc if it's loaded, without loading it or waiting for its lock */
  readLoadedDoc(itemId: ItemId): StoredDoc | undefined {
    return this.deps.docs.get(toDocumentIdFromItemId(itemId))?.doc()
  }

  /** The dependencies the doc's queued changes are waiting for. Empty when it can't be loaded. */
  async getMissingDeps(itemId: ItemId): Promise<string[]> {
    return this.withItemLock(itemId, async () => {
      const doc = (await this.findHandleInternal(itemId))?.doc()
      return doc ? Automerge.getMissingDeps(doc, []) : []
    })
  }

  shutdown(): void {
    this.isShutdown = true
  }
}
