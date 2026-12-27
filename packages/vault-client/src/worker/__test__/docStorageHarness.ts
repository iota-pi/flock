import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import * as Automerge from '@automerge/automerge/slim'
import { Repo } from '@automerge/automerge-repo/slim'
import type { ItemId } from '@vault/shared'
import type { RepoDoc } from '../docStore/AutomergeDocStore'
import { LocalDocs, type DocChunkStorage, type LocalDocHandle } from '../LocalDocs'
import type { LocalCipher } from '../localEncryption/LocalCipher'
import { createSealedRecordCodec } from '../localEncryption/sealedRecordCodec'
import { toDocumentIdFromItemId, type DocumentId } from '../utils/automerge'
import { VaultIndexedDBStorageAdapter } from '../VaultIndexedDBStorageAdapter'
import { createTestLocalCipher, seededRandom } from './testUtils'

/** Long enough that automerge-repo stores a doc only when a test flushes it */
const NEVER_SAVE_MS = 60_000

export type Handle = Pick<LocalDocHandle, 'doc' | 'change'>

/** What the engine needs from whatever loads and saves its docs */
export interface DocStorage {
  find(id: DocumentId): Promise<Handle>
  import(binary: Uint8Array, id: DocumentId): Handle
  /** The doc if it's loaded */
  peek(id: DocumentId): Handle | undefined
  flush(ids?: DocumentId[]): Promise<void>
  /** Drops the doc and its stored chunks */
  delete(id: DocumentId): Promise<void>
  close(): Promise<void>
}

export type OpenDocStorage = (adapter: VaultIndexedDBStorageAdapter) => DocStorage

/** The bytes stored at exactly this key */
export async function readChunk(adapter: VaultIndexedDBStorageAdapter, key: string[]): Promise<Uint8Array | undefined> {
  const isKey = (other: string[]) => other.length === key.length
  return (await adapter.loadRange(key, isKey))[0]?.data
}

/** Storage as the engine sets it up */
export const openEngineDocs: OpenDocStorage = adapter => {
  const docs = new LocalDocs(adapter)
  return {
    find: id => docs.find(id),
    import: (binary, id) => docs.import(id, Automerge.load<RepoDoc>(binary)),
    peek: id => docs.get(id),
    flush: ids => docs.flush(ids),
    delete: id => docs.delete(id),
    close: async () => {
      // The engine closes the database even if the docs can't be stored, as after a crash here
      await docs.shutdown().catch(() => {})
      await adapter.close()
    },
  }
}

/** Storage as builds before `LocalDocs` set it up, with automerge-repo */
export const openRepoDocs: OpenDocStorage = adapter => {
  let isFlushed = false
  const storage = {
    load: (key: string[]) => readChunk(adapter, key),
    // Its throttled saves can run after it has shut down
    save: async (key: string[], data: Uint8Array) => (isFlushed ? undefined : adapter.save(key, data)),
    remove: (key: string[]) => adapter.remove(key),
    loadRange: (prefix: string[]) => adapter.loadRange(prefix),
    removeRange: (prefix: string[]) => adapter.removeRange(prefix),
  }
  const repo = new Repo({ storage, network: [], saveDebounceRate: NEVER_SAVE_MS })
  let closing: Promise<void> | undefined
  return {
    find: id => repo.find<RepoDoc>(id) as Promise<Handle>,
    import: (binary, docId) => repo.import<RepoDoc>(binary, { docId }) as Handle,
    peek: id => repo.handles[id] as Handle | undefined,
    flush: ids => repo.flush(ids),
    delete: async id => {
      repo.delete(id)
      await adapter.removeRange([id])
    },
    close: () => {
      closing ??= (async () => {
        // The Repo stores an ID of its own as it starts, and doesn't handle finding the storage closed
        await repo.storageId()
        await repo.shutdown()
        isFlushed = true
        await adapter.close()
      })()
      return closing
    },
  }
}

/** The local database of a test's one device, sealed as the app's is */
export class TestDisk {
  private constructor(private readonly cipher: LocalCipher) {}

  static async create(): Promise<TestDisk> {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', IDBKeyRange)
    return new TestDisk(await createTestLocalCipher())
  }

  openAdapter(cipher = this.cipher, onOpenFailure?: () => void): VaultIndexedDBStorageAdapter {
    return new VaultIndexedDBStorageAdapter('docs', { codec: createSealedRecordCodec(() => cipher), onOpenFailure })
  }

  private async withAdapter<T>(task: (adapter: VaultIndexedDBStorageAdapter) => Promise<T>, cipher?: LocalCipher): Promise<T> {
    const adapter = this.openAdapter(cipher)
    try {
      return await task(adapter)
    } finally {
      await adapter.close()
    }
  }

  chunks(id: DocumentId): Promise<{ key: string[]; data: Uint8Array | undefined }[]> {
    return this.withAdapter(adapter => adapter.loadRange([id]))
  }

  async keys(id: DocumentId): Promise<string[]> {
    return (await this.chunks(id)).map(({ key }) => key.join('/'))
  }

  write(key: string[], data: Uint8Array): Promise<void> {
    return this.withAdapter(adapter => adapter.save(key, data))
  }

  has(key: string[]): Promise<boolean> {
    return this.withAdapter(adapter => adapter.has(key))
  }

  /** Stores a chunk that this device's key can't open */
  async writeUnreadable(key: string[]): Promise<void> {
    await this.withAdapter(adapter => adapter.save(key, new Uint8Array([1])), await createTestLocalCipher())
  }

  remove(key: string[]): Promise<void> {
    return this.withAdapter(adapter => adapter.remove(key))
  }

  /** The doc held by the chunks on disk, read without the code under test. Null when there are none. */
  async readDoc(id: DocumentId): Promise<Automerge.Doc<RepoDoc> | null> {
    const chunks = await this.chunks(id)
    if (chunks.length === 0) return null
    return chunks.reduce(
      (doc, { data }) => Automerge.loadIncremental(doc, data!),
      Automerge.init<RepoDoc>(),
    )
  }
}

export type WriteMethod = 'save' | 'remove' | 'removeRange'
const WRITE_METHODS: WriteMethod[] = ['save', 'remove', 'removeRange']

/** Calls `before` ahead of each of the adapter's writes, which waits for it and fails if it throws */
export function interceptWrites(
  adapter: DocChunkStorage,
  before: (method: WriteMethod, key: string[], write: () => Promise<void>) => Promise<void>,
): void {
  for (const method of WRITE_METHODS) {
    const original = adapter[method].bind(adapter) as (key: string[], data?: Uint8Array) => Promise<void>
    vi.spyOn(adapter, method).mockImplementation(async (key: string[], data?: Uint8Array) => {
      await before(method, key, () => original(key, data))
    })
  }
}

/**
 * Stops the adapter taking writes as a dying tab does, at its nth (from 0). With `reachesDisk` that
 * write is stored, but its caller never hears.
 */
export function crashAtWrite(
  adapter: DocChunkStorage,
  n: number,
  { reachesDisk }: { reachesDisk: boolean },
): { hasCrashed: () => boolean } {
  let count = 0
  interceptWrites(adapter, async (_method, _key, write) => {
    const index = count
    count += 1
    if (index < n || (index === n && reachesDisk)) await write()
    if (index >= n) throw new DOMException('The device crashed', 'AbortError')
  })
  return { hasCrashed: () => count > n }
}

export const docIdOf = (id: string) => toDocumentIdFromItemId(id as ItemId)

/** Text that doesn't compress to almost nothing, so chunk sizes follow the lengths of edits */
export function randomText(length: number, seed: number): string {
  const random = seededRandom(seed)
  return Array.from({ length }, () => String.fromCharCode(33 + Math.floor(random() * 90))).join('')
}

/** A new doc large enough that its first edits are saved as incremental chunks */
export function largeDoc(): Automerge.Doc<RepoDoc> {
  return Automerge.from<RepoDoc>({ body: randomText(4000, 1) })
}

export const largeDocBinary = () => Automerge.save(largeDoc())
