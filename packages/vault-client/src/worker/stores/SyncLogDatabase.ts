import {
  getSyncLogDatabaseName,
  SYNC_LOG_STORES,
  type ReservedSyncLogStoreName,
  type SyncLogStoreName,
} from '../../shared/syncLogStorage'
import type { ItemSyncRecord } from './itemSyncRecords'
import { runStorageOperation } from '../../utils/storageManager'
import { IndexedDBConnection } from '../../utils/IndexedDBConnection'

/** 2 added the `items` store, and 3 removed `snapshot-rechecks` */
const DB_VERSION = 3

/**
 * Stores that older versions created. Every device reaches version 3 in the migration app, which
 * the device level 4 gate sends it to, so this can go when level 4 is retired.
 */
const REMOVED_STORES = ['snapshot-rechecks']

/**
 * The stores a new database gets. The reserved names (`outbox`, `first-start`, `unconfirmed-pulls`)
 * aren't created: an older database keeps them, which needs no version change.
 */
const KEY_PATHS: Record<SyncLogStoreName, string> = {
  [SYNC_LOG_STORES.parked]: 'seq',
  [SYNC_LOG_STORES.items]: 'itemId',
}

/**
 * The account's sync log database, opened on first use. It talks to IndexedDB directly rather than
 * through localforage, because clearing a pending mark must compare and write in one transaction:
 * a displaced (frozen) session can still write one.
 */
export class SyncLogDatabase {
  private readonly connection: IndexedDBConnection

  constructor(accountId: string) {
    this.connection = new IndexedDBConnection(getSyncLogDatabaseName(accountId), {
      label: 'sync log database',
      version: DB_VERSION,
      upgrade: db => {
        for (const name of REMOVED_STORES) {
          if (db.objectStoreNames.contains(name)) {
            db.deleteObjectStore(name)
          }
        }
        for (const [name, keyPath] of Object.entries(KEY_PATHS)) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, { keyPath })
          }
        }
      },
    })
  }

  /** Counts the items with pending marks, for a session that can't open the rest of local storage */
  static async countPending(accountId: string): Promise<number> {
    const database = new SyncLogDatabase(accountId)
    try {
      const records = await database.getAll<ItemSyncRecord>(SYNC_LOG_STORES.items)
      return records.filter(record => record.pending !== undefined).length
    } finally {
      await database.close()
    }
  }

  private transact<T>(
    store: SyncLogStoreName,
    mode: IDBTransactionMode,
    task: (objectStore: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    return this.connection.run(store, mode, transaction => task(transaction.objectStore(store)))
  }

  async get<T>(store: SyncLogStoreName, key: IDBValidKey): Promise<T | undefined> {
    return this.transact<T>(store, 'readonly', objectStore => objectStore.get(key))
  }

  async getAll<T>(store: SyncLogStoreName): Promise<T[]> {
    return await this.transact<T[]>(store, 'readonly', objectStore => objectStore.getAll()) ?? []
  }

  async put(store: SyncLogStoreName, ...records: object[]): Promise<void> {
    if (records.length === 0) return
    await this.transact(store, 'readwrite', objectStore => {
      for (const record of records) {
        objectStore.put(record)
      }
    })
  }

  async delete(store: SyncLogStoreName, ...keys: IDBValidKey[]): Promise<void> {
    if (keys.length === 0) return
    await this.transact(store, 'readwrite', objectStore => {
      for (const key of keys) {
        objectStore.delete(key)
      }
    })
  }

  /**
   * Replaces the record at each key with what `update` makes of the current one, in one transaction.
   * `update` gets undefined for a key with no record, and returning undefined leaves the key as it is.
   */
  async update<T extends object>(
    store: SyncLogStoreName,
    keys: IDBValidKey[],
    update: (current: T | undefined, key: IDBValidKey) => T | undefined,
  ): Promise<void> {
    if (keys.length === 0) return
    await this.transact(store, 'readwrite', objectStore => {
      for (const key of keys) {
        const current = objectStore.get(key) as IDBRequest<T | undefined>
        current.onsuccess = () => {
          const next = update(current.result, key)
          if (next !== undefined) objectStore.put(next)
        }
      }
    })
  }

  /**
   * Runs `task` over a reserved store and a store in use, in one read-write transaction, for the
   * migration app's imports. Returns false without running it if this database lacks the reserved
   * store, as a new one does.
   */
  async migrateFromReserved(
    reserved: ReservedSyncLogStoreName,
    store: SyncLogStoreName,
    task: (from: IDBObjectStore, to: IDBObjectStore) => void,
  ): Promise<boolean> {
    const db = await runStorageOperation(() => this.connection.open())
    if (!db.objectStoreNames.contains(reserved)) return false
    await this.connection.run([reserved, store], 'readwrite', transaction => {
      task(transaction.objectStore(reserved), transaction.objectStore(store))
    })
    return true
  }

  /** Closes the connection for good, once the requests in progress have finished: later ones reject */
  close(): Promise<void> {
    return this.connection.close()
  }
}
