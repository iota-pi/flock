import {
  getSyncLogDatabaseName,
  SYNC_LOG_STORES,
  type ReservedSyncLogStoreName,
  type SyncLogStoreName,
} from '../../shared/syncLogStorage'
import type { ItemSyncRecord } from './itemSyncRecords'
import { runStorageOperation } from '../../utils/storageManager'
import { isAbortError } from '../../utils/abort'
import { createLogger } from '../../utils/logger'
import { YIELDED_DATABASE_MESSAGE } from '../utils/yieldedDatabase'

const log = createLogger('SyncLogDatabase')

const DELETED_DATABASE_MESSAGE = 'The sync log database was deleted while this session was using it'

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
  private dbPromise: Promise<IDBDatabase> | null = null
  /**
   * Why every request rejects, once `close` or a `versionchange` event has closed this for good, or
   * a reopen found the database gone. Opening again would recreate a database that a data clear, here
   * or in another tab, has deleted.
   */
  private closedReason: string | null = null
  private hasOpened = false

  constructor(private readonly accountId: string) {}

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

  /** The open connection, opening one if there's none or the browser closed the last one */
  private open(): Promise<IDBDatabase> {
    if (this.closedReason !== null) {
      return Promise.reject(new Error(this.closedReason))
    }
    if (!this.dbPromise) {
      const opening = this.connect()
      this.dbPromise = opening
      opening.then(
        db => {
          // Fires only when the browser closes the connection, such as after a storage fault
          db.onclose = () => {
            log.warn('The browser closed the sync log database')
            this.forget(opening)
          }
        },
        () => this.forget(opening),
      )
    }
    return this.dbPromise
  }

  /** Has the next request open a new connection, unless one has already replaced this one */
  private forget(connection: Promise<IDBDatabase>): void {
    if (this.dbPromise === connection) this.dbPromise = null
  }

  private connect(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(getSyncLogDatabaseName(this.accountId), DB_VERSION)
      let isDeleted = false
      request.onupgradeneeded = event => {
        // This session loaded its records at start and saves only what it changes, so in an empty
        // database the next start would take a few records for the whole set
        if (this.hasOpened && event.oldVersion === 0) {
          log.error('The sync log database was deleted while in use')
          isDeleted = true
          this.closedReason ??= DELETED_DATABASE_MESSAGE
          // Which leaves no database behind
          request.transaction?.abort()
          return
        }
        const db = request.result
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
      }
      request.onerror = () => reject(isDeleted ? new Error(DELETED_DATABASE_MESSAGE) : request.error)
      request.onsuccess = () => {
        const db = request.result
        this.hasOpened = true
        // Another tab is deleting the database, which an open connection would block, or its newer
        // build is upgrading it, after which this build can't open it
        db.onversionchange = () => {
          log.warn('Closing the sync log database for another tab')
          this.closedReason ??= YIELDED_DATABASE_MESSAGE
          db.close()
          this.dbPromise = null
        }
        resolve(db)
      }
    })
  }

  /** Runs `task` in one transaction, and resolves once it commits */
  private async runTransaction(
    stores: string | string[],
    mode: IDBTransactionMode,
    task: (transaction: IDBTransaction) => void,
  ): Promise<void> {
    const opening = this.open()
    const db = await opening
    let transaction: IDBTransaction
    try {
      transaction = db.transaction(stores, mode)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error
      // The connection has closed, but its `close` event hasn't fired yet, or never will
      this.forget(opening)
      transaction = (await this.open()).transaction(stores, mode)
    }
    await new Promise<void>((resolve, reject) => {
      // A failed request aborts its transaction, which then has the request's error
      transaction.onabort = () => {
        const { error } = transaction
        // The browser aborts what's in flight when it closes the connection. An AbortError would look
        // like a cancelled poll rather than a failed one (rule 4).
        reject(error && !isAbortError(error)
          ? error
          : new Error('A sync log database transaction was aborted', { cause: error }))
      }
      transaction.oncomplete = () => resolve()
      task(transaction)
    })
  }

  /** Runs `task` in one transaction and resolves with its request's result once the transaction commits */
  private async transact<T>(
    store: SyncLogStoreName,
    mode: IDBTransactionMode,
    task: (objectStore: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    return runStorageOperation(async () => {
      let result: T | undefined
      await this.runTransaction(store, mode, transaction => {
        const request = task(transaction.objectStore(store))
        if (request) {
          request.addEventListener('success', () => {
            result = request.result
          })
        }
      })
      return result
    })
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
    return runStorageOperation(async () => {
      const db = await this.open()
      if (!db.objectStoreNames.contains(reserved)) return false
      await this.runTransaction([reserved, store], 'readwrite', transaction => {
        task(transaction.objectStore(reserved), transaction.objectStore(store))
      })
      return true
    })
  }

  /** Closes the connection for good: requests after this reject */
  async close(): Promise<void> {
    this.closedReason ??= 'The sync log database is closed'
    const opening = this.dbPromise
    this.dbPromise = null
    if (!opening) return
    try {
      (await opening).close()
    } catch (error) {
      log.warn('Failed to close the sync log database', error)
    }
  }
}
