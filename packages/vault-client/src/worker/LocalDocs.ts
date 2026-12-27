import * as Automerge from '@automerge/automerge/slim'
import { untilAborted } from '../utils/abort'
import { KeyedAsyncMutex } from '../utils/AsyncMutex'
import { createLogger } from '../utils/logger'
import { areHeadsEqual, type DocumentId } from './utils/automerge'

const log = createLogger('LocalDocs')

/** A doc whose snapshot is smaller than this is always saved whole */
const MIN_INCREMENTAL_SNAPSHOT_BYTES = 1024

type DocContents = Record<string, unknown>
type Doc = Automerge.Doc<DocContents>

export type StorageKey = string[]

export interface Chunk {
  key: StorageKey
  /** Missing when the record can't be used */
  data: Uint8Array | undefined
}

/** The parts of the storage adapter that docs are kept in */
export interface DocChunkStorage {
  /**
   * Every chunk under the prefix, read in one transaction. Records whose keys `isWanted` refuses are left
   * out without being decoded, so one that can't be opened doesn't fail the read.
   */
  loadRange(prefix: StorageKey, isWanted?: (key: StorageKey) => boolean): Promise<Chunk[]>
  save(key: StorageKey, data: Uint8Array): Promise<void>
  remove(key: StorageKey): Promise<void>
  removeRange(prefix: StorageKey): Promise<void>
}

/** Rejects a `find` for a doc with nothing stored, or only changes that wait for others */
export class NoStoredChangesError extends Error {
  constructor(documentId: DocumentId) {
    super(`Document ${documentId} has no changes stored`)
    this.name = 'NoStoredChangesError'
  }
}

/** Refuses an edit made once the docs have shut down */
class DocsShutDownError extends Error {
  constructor(documentId: DocumentId) {
    super(`Document ${documentId} can't be changed, as the docs have shut down`)
    this.name = 'DocsShutDownError'
  }
}

/**
 * A doc that has loaded. A change is only in memory until `LocalDocs.flush` stores it. Edits throw once the
 * doc has been deleted or the docs have shut down, since nothing would store them.
 */
export interface LocalDocHandle {
  readonly documentId: DocumentId
  doc(): Doc
  change(change: (draft: DocContents) => void): void
  /** Replaces the doc with what `update` returns, which must hold every change the doc has */
  update(update: (doc: Doc) => Doc): void
}

class LocalDoc implements LocalDocHandle {
  /** Set once the doc has been deleted */
  isDeleted = false

  constructor(
    readonly documentId: DocumentId,
    private current: Doc,
    private readonly docs: { readonly isShutDown: boolean },
    private readonly onNewChanges: () => void,
  ) {}

  doc(): Doc {
    return this.current
  }

  change(change: (draft: DocContents) => void): void {
    this.update(doc => Automerge.change(doc, change))
  }

  update(update: (doc: Doc) => Doc): void {
    if (this.isDeleted) throw new Error(`Document ${this.documentId} has been deleted`)
    if (this.docs.isShutDown) throw new DocsShutDownError(this.documentId)
    const before = Automerge.getHeads(this.current)
    this.current = update(this.current)
    if (areHeadsEqual(before, Automerge.getHeads(this.current))) return
    this.onNewChanges()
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

/**
 * Whether a record holds changes of its doc. automerge-repo could also keep a `sync-state` record for each
 * peer under the doc's ID, which isn't part of the doc, so it's neither loaded nor compacted away.
 */
function isDocChunk([, type]: StorageKey): boolean {
  return type === 'snapshot' || type === 'incremental'
}

function sizeOf(chunks: StoredChunk[], type: 'snapshot' | 'incremental'): number {
  return chunks.reduce((total, { key, size }) => total + (key[1] === type ? size : 0), 0)
}

export interface LocalDocsOptions {
  /** Called when a doc gets new changes, or is added, but not when it loads */
  onChange?: (documentId: DocumentId, doc: Doc) => void
}

/**
 * The account's docs: loads each one once, saves it when told to, and compacts it. This holds the only
 * copy of edits that haven't synced, so it follows these rules:
 *
 * - A change is saved only by `flush`, or by `shutdown`. Whatever changes a doc flushes it before it reports
 *   success. If that fails, the change stays in memory, and the next flush includes it.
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
  isShutDown = false

  constructor(private readonly storage: DocChunkStorage, private readonly options: LocalDocsOptions = {}) {}

  /** The doc, if it's loaded */
  get(documentId: DocumentId): LocalDocHandle | undefined {
    return this.entries.get(documentId)?.doc
  }

  /**
   * Finds a doc, loading it if need be. Rejects with `NoStoredChangesError` if there's nothing to load, or
   * another error if it can't be read. `signal` only stops this caller waiting: the load carries on, and a
   * later find can use it.
   */
  async find(documentId: DocumentId, { signal }: { signal?: AbortSignal } = {}): Promise<LocalDocHandle> {
    signal?.throwIfAborted()
    const loaded = this.entries.get(documentId)
    if (loaded) return loaded.doc
    const load = this.loads.get(documentId) ?? this.startLoad(documentId)
    return signal ? untilAborted(load, signal) : load
  }

  private startLoad(documentId: DocumentId): Promise<LocalDocHandle> {
    const load: Promise<LocalDocHandle> = this.storageQueue
      .runExclusive(documentId, async () => {
        const { data, chunks } = await this.readChunks(documentId)
        // The doc was deleted meanwhile, and may have a new load by now
        if (this.loads.get(documentId) !== load) {
          throw new Error(`Document ${documentId} was deleted while it was loading`)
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
    const stored = Automerge.loadIncremental(Automerge.init<DocContents>(), data)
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
    if (storedHeads.length === 0) throw new NoStoredChangesError(documentId)
    return this.addEntry(documentId, stored, { storedHeads, chunks }).doc
  }

  private addEntry(
    documentId: DocumentId,
    doc: Doc,
    stored: Pick<DocEntry, 'storedHeads' | 'chunks'> = { storedHeads: [], chunks: [] },
  ): DocEntry {
    const entry: DocEntry = {
      doc: new LocalDoc(documentId, doc, this, () => this.handleNewChanges(entry)),
      ...stored,
    }
    this.entries.set(documentId, entry)
    return entry
  }

  private handleNewChanges(entry: DocEntry): void {
    this.options.onChange?.(entry.doc.documentId, entry.doc.doc())
  }

  /**
   * Reads the doc's chunks, snapshots first. It takes one read: a thawed tab that compacted the doc between
   * two would hide the changes it moved from the incremental chunks to a new snapshot.
   */
  private async readChunks(documentId: DocumentId): Promise<{ data: Uint8Array; chunks: StoredChunk[] }> {
    const found = (await this.storage.loadRange([documentId], isDocChunk))
      .flatMap(({ key, data }) => (data ? [{ key, data }] : []))
    const isSnapshot = ({ key }: { key: StorageKey }) => key[1] === 'snapshot'
    const read = [...found.filter(isSnapshot), ...found.filter(chunk => !isSnapshot(chunk))]
    return {
      data: concatenate(read.map(({ data }) => data)),
      chunks: read.map(({ key, data }) => ({ key, size: data.length })),
    }
  }

  /**
   * Merges `incoming` into the loaded doc, or adds it as a new one, which takes it over. The caller must
   * know that nothing is stored for a doc that isn't loaded. If something is, it's kept, and merges in at
   * the next load.
   */
  import(documentId: DocumentId, incoming: Doc): LocalDocHandle {
    const existing = this.get(documentId)
    if (existing) {
      existing.update(doc => Automerge.merge(doc, incoming))
      return existing
    }
    if (this.isShutDown) throw new DocsShutDownError(documentId)
    const entry = this.addEntry(documentId, incoming)
    this.handleNewChanges(entry)
    return entry.doc
  }

  private save(entry: DocEntry): Promise<void> {
    const { documentId } = entry.doc
    return this.storageQueue.runExclusive(documentId, async () => {
      // Deleted while this waited
      if (entry.doc.isDeleted) return
      // Read once, since edits can land while this writes
      const doc = entry.doc.doc()
      const heads = Automerge.getHeads(doc)
      if (areHeadsEqual(heads, entry.storedHeads)) return
      if (this.shouldCompact(entry)) {
        await this.saveSnapshot(entry, doc, heads)
      } else {
        await this.saveIncremental(entry, doc, heads)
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

  /** Drops the doc and everything stored for it. Resolves once that's gone from disk. */
  async delete(documentId: DocumentId): Promise<void> {
    this.loads.delete(documentId)
    const entry = this.entries.get(documentId)
    if (entry) {
      entry.doc.isDeleted = true
      this.entries.delete(documentId)
    }
    // After any save in progress, which would otherwise put a chunk back
    await this.storageQueue.runExclusive(documentId, () => this.storage.removeRange([documentId]))
  }

  /**
   * Refuses edits from now on, and stores what hasn't been: changes whose save failed, and those of
   * operations that were stopped before they flushed
   */
  async shutdown(): Promise<void> {
    this.isShutDown = true
    await this.flush()
  }
}
