import { IndexedDBConnection } from '../utils/IndexedDBConnection'
import type { Chunk, DocChunkStorage, StorageKey } from './LocalDocs'

/**
 * Turns a chunk's bytes into the record stored in IndexedDB and back. Both run outside any
 * IndexedDB transaction, so they may await anything.
 */
export interface RecordCodec {
  encode(key: StorageKey, bytes: Uint8Array): Promise<unknown>
  /** Throws when the record can't be opened. Never return undefined for a record that failed. */
  decode(key: StorageKey, record: unknown): Promise<Uint8Array | undefined>
}

/** The `{ key, binary }` records the adapter has always stored */
const plaintextRecordCodec: RecordCodec = {
  encode: async (key, bytes) => ({ key, binary: bytes }),
  decode: async (_key, record) => {
    if (record && typeof record === 'object' && 'binary' in record) {
      return (record as { binary: Uint8Array }).binary
    }
    return undefined
  },
}

export interface VaultIndexedDBStorageAdapterOptions {
  /** The object store holding chunks. Defaults to 'documents'. */
  storeName?: string
  /**
   * Opens the database at this version and creates `storeName` and `extraStores` on upgrade.
   * Without it the database opens at its current version, as older builds did.
   */
  version?: number
  extraStores?: string[]
  codec?: RecordCodec
  /** Called for each record the codec fails to decode, before the load rejects */
  onOpenFailure?: (key: StorageKey, error: unknown) => void
}

const META_STORE = 'meta'

/** `keyPrefix` itself and every key under it */
function prefixRange(keyPrefix: string[]): IDBKeyRange {
  return IDBKeyRange.bound(keyPrefix, [...keyPrefix, '\uffff'])
}

/** The docs' chunks and the `meta` values, in a database that is opened straight away */
export class VaultIndexedDBStorageAdapter implements DocChunkStorage {
  private readonly connection: IndexedDBConnection
  private readonly storeName: string
  private readonly codec: RecordCodec
  private readonly onOpenFailure: ((key: StorageKey, error: unknown) => void) | undefined

  constructor(databaseName: string, options: VaultIndexedDBStorageAdapterOptions = {}) {
    const { storeName = 'documents', version, extraStores = [] } = options
    this.storeName = storeName
    this.codec = options.codec ?? plaintextRecordCodec
    this.onOpenFailure = options.onOpenFailure
    this.connection = new IndexedDBConnection(databaseName, {
      label: 'local database',
      version,
      upgrade: db => {
        for (const name of version === undefined ? [storeName] : [storeName, ...extraStores]) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name)
        }
      },
    })
    // The first operation tries again if this fails
    this.connection.open().catch(() => {})
  }

  /** Closes the database for good, once the operations in progress have finished */
  close(): Promise<void> {
    return this.connection.close()
  }

  private transact<T = undefined>(
    storeName: string,
    mode: IDBTransactionMode,
    task: (store: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    return this.connection.run(storeName, mode, transaction => task(transaction.objectStore(storeName)))
  }

  private async decode(key: StorageKey, record: unknown): Promise<Uint8Array | undefined> {
    try {
      return await this.codec.decode(key, record)
    } catch (error) {
      this.onOpenFailure?.(key, error)
      throw error
    }
  }

  private async decodeChunks(records: { key: StorageKey, record: unknown }[]): Promise<Chunk[]> {
    return Promise.all(records.map(async ({ key, record }) => ({ key, data: await this.decode(key, record) })))
  }

  private async readRecords(range: IDBKeyRange | undefined, limit = Infinity): Promise<{ key: StorageKey, record: unknown }[]> {
    const records: { key: StorageKey, record: unknown }[] = []
    await this.transact(this.storeName, 'readonly', store => {
      const request = store.openCursor(range)
      request.onsuccess = () => {
        const cursor = request.result
        if (cursor && records.length < limit) {
          records.push({ key: cursor.key as StorageKey, record: cursor.value })
          cursor.continue()
        }
      }
    })
    return records
  }

  async save(key: string[], binary: Uint8Array): Promise<void> {
    const record = await this.codec.encode(key, binary)
    await this.transact(this.storeName, 'readwrite', store => {
      store.put(record, key)
    })
  }

  async remove(key: string[]): Promise<void> {
    await this.transact(this.storeName, 'readwrite', store => store.delete(key))
  }

  async loadRange(keyPrefix: string[], isWanted: (key: StorageKey) => boolean = () => true): Promise<Chunk[]> {
    const records = await this.readRecords(prefixRange(keyPrefix))
    return this.decodeChunks(records.filter(({ key }) => isWanted(key)))
  }

  /** Up to `limit` chunks in key order, starting after `afterKey` (exclusive), or from the start */
  async loadPage(afterKey: string[] | undefined, limit: number): Promise<Chunk[]> {
    if (limit <= 0) {
      return []
    }
    const range = afterKey ? IDBKeyRange.lowerBound(afterKey, true) : undefined
    return this.decodeChunks(await this.readRecords(range, limit))
  }

  /** Reads a value from the `meta` store, which the database must have been opened with */
  async getMeta<T = unknown>(key: IDBValidKey): Promise<T | undefined> {
    return this.transact<T>(META_STORE, 'readonly', store => store.get(key))
  }

  /** Adds a value to the `meta` store. Rejects with a `ConstraintError` if the key exists. */
  async addMeta(key: IDBValidKey, value: unknown): Promise<void> {
    await this.transact(META_STORE, 'readwrite', store => {
      store.add(value, key)
    })
  }

  async putMeta(key: IDBValidKey, value: unknown): Promise<void> {
    await this.transact(META_STORE, 'readwrite', store => {
      store.put(value, key)
    })
  }

  async removeRange(keyPrefix: string[]): Promise<void> {
    await this.transact(this.storeName, 'readwrite', store => store.delete(prefixRange(keyPrefix)))
  }

  async has(keyPrefix: string[]): Promise<boolean> {
    const range = keyPrefix.length > 0 ? prefixRange(keyPrefix) : undefined
    const cursor = await this.transact(this.storeName, 'readonly', store => (
      typeof store.openKeyCursor === 'function' ? store.openKeyCursor(range) : store.openCursor(range)
    ) as IDBRequest<IDBCursor | null>)
    return cursor != null
  }
}
