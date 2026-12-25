import * as Automerge from '@automerge/automerge/slim'
import {
  interpretAsDocumentId,
  type AutomergeUrl,
  type Chunk,
  type DocumentId,
  type StorageKey,
} from '@automerge/automerge-repo/slim'
import { untilAborted } from '../utils/abort'
import { KeyedAsyncMutex } from '../utils/AsyncMutex'
import { createLogger } from '../utils/logger'
import { areHeadsEqual } from './utils/automerge'

const log = createLogger('LocalDocs')

const DEFAULT_SAVE_DELAY_MS = 100
/** A doc whose snapshot is smaller than this is always saved whole */
const MIN_INCREMENTAL_SNAPSHOT_BYTES = 1024

type RepoDoc = Record<string, unknown>
type Doc = Automerge.Doc<RepoDoc>

/** The parts of the storage adapter that docs are kept in */
export interface DocChunkStorage {
  loadRange(prefix: StorageKey): Promise<Chunk[]>
  save(key: StorageKey, data: Uint8Array): Promise<void>
  remove(key: StorageKey): Promise<void>
  removeRange(prefix: StorageKey): Promise<void>
}

export interface LocalDocHandle {
  readonly documentId: DocumentId
  /** False once the doc has been deleted or dropped from memory */
  isReady(): boolean
  doc(): Doc
  change(change: (draft: RepoDoc) => void): void
  /** Replaces the doc with what `update` returns, which must hold every change the doc has */
  update(update: (doc: Doc) => Doc): void
  on(event: 'change', listener: () => void): unknown
  off(event: 'change', listener: () => void): unknown
}

class LocalDoc implements LocalDocHandle {
  private readonly listeners = new Set<() => void>()
  private isDiscarded = false

  constructor(
    readonly documentId: DocumentId,
    private current: Doc,
    private readonly onNewChanges: () => void,
  ) {}

  isReady(): boolean {
    return !this.isDiscarded
  }

  doc(): Doc {
    return this.current
  }

  change(change: (draft: RepoDoc) => void): void {
    this.update(doc => Automerge.change(doc, change))
  }

  update(update: (doc: Doc) => Doc): void {
    // Nothing would ever store the change
    if (this.isDiscarded) throw new Error(`Document ${this.documentId} is no longer in use`)
    const before = Automerge.getHeads(this.current)
    this.current = update(this.current)
    if (areHeadsEqual(before, Automerge.getHeads(this.current))) return
    this.onNewChanges()
    for (const listener of Array.from(this.listeners)) listener()
  }

  on(_event: 'change', listener: () => void): void {
    this.listeners.add(listener)
  }

  off(_event: 'change', listener: () => void): void {
    this.listeners.delete(listener)
  }

  discard(): void {
    this.isDiscarded = true
  }
}

interface StoredChunk {
  key: StorageKey
  size: number
}

interface DocEntry {
  doc: LocalDoc
  /** The heads that `chunks` add up to */
  storedHeads: string[]
  /** The chunks on disk whose changes the doc is known to have, so a snapshot of it can replace them */
  chunks: StoredChunk[]
  saveTimer?: ReturnType<typeof setTimeout>
  lastSavedAt: number
}

function concatenate(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

function sizeOf(chunks: StoredChunk[], type: 'snapshot' | 'incremental'): number {
  return chunks.reduce((total, { key, size }) => total + (key[1] === type ? size : 0), 0)
}

/**
 * The account's docs: loads each one once, saves it as it changes, and compacts it. This holds the only
 * copy of edits that haven't synced, so it follows these rules:
 *
 * - A doc is visible only once everything stored for it has loaded. A failed read rejects, and the next
 *   `find` reads again.
 * - A doc's loads, saves and removals run one at a time.
 * - A chunk is removed only once a snapshot that holds its changes is stored, so a crash at any point
 *   leaves every change on disk. Chunks this never loaded are left alone.
 *
 * It stores what automerge-repo 2.x did, which builds before it used: whole snapshots at
 * `[documentId, 'snapshot', hash of the heads]`, and the changes since the last save at
 * `[documentId, 'incremental', hash of the bytes]`. Both can open each other's data, so a release can be
 * rolled back.
 */
export class LocalDocs {
  private readonly entries = new Map<DocumentId, DocEntry>()
  private readonly loads = new Map<DocumentId, Promise<LocalDocHandle>>()
  /** Runs one load, save or removal of a doc at a time */
  private readonly storageQueue = new KeyedAsyncMutex<DocumentId>()
  private isShutDown = false

  constructor(
    private readonly storage: DocChunkStorage,
    /** The least time between a doc's saves, other than flushes */
    private readonly saveDelayMs = DEFAULT_SAVE_DELAY_MS,
  ) {}

  /** The docs that have loaded */
  get handles(): Record<DocumentId, LocalDocHandle> {
    return Object.fromEntries(Array.from(this.entries, ([documentId, { doc }]) => [documentId, doc]))
  }

  /**
   * Finds a doc, loading it if need be. Rejects if it has no changes stored or can't be read. `signal`
   * only stops this caller waiting: the load carries on, and a later find can use it.
   */
  async find(id: AutomergeUrl | DocumentId, { signal }: { signal?: AbortSignal } = {}): Promise<LocalDocHandle> {
    signal?.throwIfAborted()
    const documentId = interpretAsDocumentId(id)
    const loaded = this.entries.get(documentId)
    if (loaded) return loaded.doc
    const load = this.loads.get(documentId) ?? this.startLoad(documentId)
    return signal ? untilAborted(load, signal) : load
  }

  private startLoad(documentId: DocumentId): Promise<LocalDocHandle> {
    const load: Promise<LocalDocHandle> = this.storageQueue
      .runExclusive(documentId, async () => {
        const { data, chunks } = await this.readChunks(documentId)
        // The doc was deleted or dropped meanwhile, and may have a new load by now
        if (this.loads.get(documentId) !== load) {
          throw new Error(`Document ${documentId} was removed while it was loading`)
        }
        return this.addLoaded(documentId, data, chunks)
      })
      .finally(() => {
        if (this.loads.get(documentId) === load) this.loads.delete(documentId)
      })
    this.loads.set(documentId, load)
    return load
  }

  private addLoaded(documentId: DocumentId, data: Uint8Array, chunks: StoredChunk[]): LocalDocHandle {
    const stored = Automerge.loadIncremental(Automerge.init<RepoDoc>(), data)
    const storedHeads = Automerge.getHeads(stored)
    const imported = this.entries.get(documentId)
    if (imported) {
      // It was imported while this read the disk. Nothing has saved it yet, since saves wait for loads.
      if (chunks.length > 0) {
        imported.doc.update(doc => Automerge.loadIncremental(doc, data))
        Object.assign(imported, { storedHeads, chunks })
      }
      return imported.doc
    }
    // An edit to a doc with no history, or only changes that wait for others, would start a second
    // history under its ID
    if (storedHeads.length === 0) throw new Error(`Document ${documentId} has no changes stored`)
    return this.addEntry(documentId, stored, { storedHeads, chunks })
  }

  private addEntry(
    documentId: DocumentId,
    doc: Doc,
    stored: Pick<DocEntry, 'storedHeads' | 'chunks'> = { storedHeads: [], chunks: [] },
  ): LocalDocHandle {
    const entry: DocEntry = {
      doc: new LocalDoc(documentId, doc, () => this.scheduleSave(entry)),
      lastSavedAt: Date.now(),
      ...stored,
    }
    this.entries.set(documentId, entry)
    return entry.doc
  }

  private async readChunks(documentId: DocumentId): Promise<{ data: Uint8Array; chunks: StoredChunk[] }> {
    const read = [
      ...await this.storage.loadRange([documentId, 'snapshot']),
      ...await this.storage.loadRange([documentId, 'incremental']),
    ].flatMap(({ key, data }) => (data ? [{ key, data }] : []))
    return {
      data: concatenate(read.map(({ data }) => data)),
      chunks: read.map(({ key, data }) => ({ key, size: data.length })),
    }
  }

  /** Lets the doc store read a doc's stored bytes when it can't find the doc */
  readonly storageSubsystem = {
    loadDocData: async (documentId: DocumentId): Promise<Uint8Array | null> => {
      const { data } = await this.readChunks(documentId)
      return data.length > 0 ? data : null
    },
  }

  /**
   * Adds a doc's changes to the loaded doc, or makes them a new doc. The caller must know that nothing is
   * stored for a doc that isn't loaded, though if something is, it's kept and merges in at the next load.
   */
  import(binary: Uint8Array, { docId }: { docId: DocumentId }): LocalDocHandle {
    const existing = this.entries.get(docId)
    if (existing) {
      existing.doc.update(doc => Automerge.loadIncremental(doc, binary))
      return existing.doc
    }
    const added = this.addEntry(docId, Automerge.load<RepoDoc>(binary))
    this.scheduleSave(this.entries.get(docId)!)
    return added
  }

  private scheduleSave(entry: DocEntry): void {
    if (this.isShutDown || entry.saveTimer !== undefined) return
    const wait = Math.max(0, entry.lastSavedAt + this.saveDelayMs - Date.now())
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = undefined
      this.save(entry).catch((error: unknown) => {
        // The edits stay in memory, and the next save or flush includes them
        log.error(`Failed to save ${entry.doc.documentId}:`, error)
      })
    }, wait)
  }

  private save(entry: DocEntry): Promise<void> {
    const { documentId } = entry.doc
    return this.storageQueue.runExclusive(documentId, async () => {
      // Deleted while this waited
      if (!entry.doc.isReady()) return
      // Read once, since edits can land while this writes
      const doc = entry.doc.doc()
      const heads = Automerge.getHeads(doc)
      if (areHeadsEqual(heads, entry.storedHeads)) return
      try {
        if (this.shouldCompact(entry)) {
          await this.saveSnapshot(entry, doc, heads)
        } else {
          await this.saveIncremental(entry, doc, heads)
        }
      } finally {
        entry.lastSavedAt = Date.now()
      }
    })
  }

  private shouldCompact({ storedHeads, chunks }: DocEntry): boolean {
    const snapshotSize = sizeOf(chunks, 'snapshot')
    return storedHeads.length === 0
      || snapshotSize < MIN_INCREMENTAL_SNAPSHOT_BYTES
      || sizeOf(chunks, 'incremental') >= snapshotSize
  }

  private async saveIncremental(entry: DocEntry, doc: Doc, heads: string[]): Promise<void> {
    const data = Automerge.saveSince(doc, entry.storedHeads)
    const key = [entry.doc.documentId, 'incremental', await sha256Hex(data)]
    await this.storage.save(key, data)
    entry.chunks.push({ key, size: data.length })
    entry.storedHeads = heads
  }

  private async saveSnapshot(entry: DocEntry, doc: Doc, heads: string[]): Promise<void> {
    // Includes changes that are still waiting for others, so their chunks can go too
    const data = Automerge.save(doc)
    const key = [entry.doc.documentId, 'snapshot', await sha256Hex(new TextEncoder().encode(heads.join('')))]
    await this.storage.save(key, data)

    // Only now that the snapshot is stored. A crash from here on leaves chunks that it repeats.
    const replaced = entry.chunks.filter(chunk => chunk.key[1] !== key[1] || chunk.key[2] !== key[2])
    entry.chunks = [{ key, size: data.length }, ...replaced]
    entry.storedHeads = heads
    for (const chunk of replaced) {
      try {
        await this.storage.remove(chunk.key)
      } catch (error) {
        // The doc is stored all the same, and the next compaction tries again
        log.warn(`Failed to remove an old chunk of ${entry.doc.documentId}:`, error)
        return
      }
      entry.chunks = entry.chunks.filter(({ key: kept }) => kept !== chunk.key)
    }
  }

  /** Stores the edits so far to these docs that are loaded, or to all. Rejects if any couldn't be stored. */
  async flush(documentIds: DocumentId[] = Array.from(this.entries.keys())): Promise<void> {
    const entries = documentIds.flatMap(documentId => this.entries.get(documentId) ?? [])
    const results = await Promise.allSettled(entries.map(entry => this.save(entry)))
    const failures = results.flatMap(result => (result.status === 'rejected' ? [result.reason as unknown] : []))
    if (failures.length > 0) {
      throw new AggregateError(failures, `Failed to save ${failures.length} of ${entries.length} docs`)
    }
  }

  /** Drops the doc from memory, along with any edits that haven't been stored */
  removeFromCache(documentId: DocumentId): void {
    this.loads.delete(documentId)
    const entry = this.entries.get(documentId)
    if (!entry) return
    clearTimeout(entry.saveTimer)
    entry.doc.discard()
    this.entries.delete(documentId)
  }

  /** Drops the doc and everything stored for it. Resolves once that's gone from disk. */
  async delete(documentId: DocumentId): Promise<void> {
    this.removeFromCache(documentId)
    // After any save in progress, which would otherwise put a chunk back
    await this.storageQueue.runExclusive(documentId, () => this.storage.removeRange([documentId]))
  }

  /** Stores what hasn't been saved. Edits made after this aren't saved. */
  async shutdown(): Promise<void> {
    this.isShutDown = true
    for (const entry of this.entries.values()) clearTimeout(entry.saveTimer)
    await this.flush()
  }
}
