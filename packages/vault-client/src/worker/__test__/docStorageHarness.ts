import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import * as Automerge from '@automerge/automerge/slim'
import type { ItemId } from '@vault/shared'
import type { StoredDoc } from '../docStore/AutomergeDocStore'
import { LocalDocs, type DocChunkStorage, type LocalDocHandle } from '../LocalDocs'
import type { LocalCipher } from '../localEncryption/LocalCipher'
import { createSealedRecordCodec } from '../localEncryption/sealedRecordCodec'
import { toDocumentIdFromItemId, type DocumentId } from '../utils/automerge'
import { VaultIndexedDBStorageAdapter } from '../VaultIndexedDBStorageAdapter'
import { createTestLocalCipher, seededRandom } from './testUtils'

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

/** The bytes stored at exactly this key */
export async function readChunk(adapter: VaultIndexedDBStorageAdapter, key: string[]): Promise<Uint8Array | undefined> {
  const isKey = (other: string[]) => other.length === key.length
  return (await adapter.loadRange(key, isKey))[0]?.data
}

/** Storage as the engine sets it up */
export function openEngineDocs(adapter: VaultIndexedDBStorageAdapter): DocStorage {
  const docs = new LocalDocs(adapter, { onChange: () => {} })
  return {
    find: id => docs.find(id),
    import: (binary, id) => docs.import(id, Automerge.load<StoredDoc>(binary)),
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
  async readDoc(id: DocumentId): Promise<Automerge.Doc<StoredDoc> | null> {
    const chunks = await this.chunks(id)
    if (chunks.length === 0) return null
    return chunks.reduce(
      (doc, { data }) => Automerge.loadIncremental(doc, data!),
      Automerge.init<StoredDoc>(),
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
export function largeDoc(): Automerge.Doc<StoredDoc> {
  return Automerge.from<StoredDoc>({ body: randomText(4000, 1) })
}

export const largeDocBinary = () => Automerge.save(largeDoc())
