import { IndexedDBConnection } from './IndexedDBConnection'

/** The changes an update can make to the value it read, in the same transaction */
export interface ValueWriter {
  put: (value: unknown) => void
  delete: () => void
}

/**
 * A database with one store of values under separate string keys, laid out as localforage does, which
 * older builds open these databases with. It opens at whatever version the database has. Like the
 * connection it holds, it's opened by the first request and closed for good by `close`.
 */
export class KeyValueStore {
  private readonly connection: IndexedDBConnection

  constructor(databaseName: string, private readonly storeName: string, label: string) {
    this.connection = new IndexedDBConnection(databaseName, {
      label,
      requiredStore: storeName,
      upgrade: db => {
        db.createObjectStore(storeName)
      },
    })
  }

  private transact<T>(
    mode: IDBTransactionMode,
    task: (store: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    return this.connection.run(this.storeName, mode, transaction => task(transaction.objectStore(this.storeName)))
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.transact<T>('readonly', store => store.get(key))
  }

  async getAll(): Promise<unknown[]> {
    return await this.transact<unknown[]>('readonly', store => store.getAll()) ?? []
  }

  async count(): Promise<number> {
    return await this.transact('readonly', store => store.count()) ?? 0
  }

  /** Stores every entry in one transaction, so all of them or none */
  async put(...entries: [key: string, value: unknown][]): Promise<void> {
    await this.transact('readwrite', store => {
      for (const [key, value] of entries) {
        store.put(value, key)
      }
    })
  }

  async delete(key: string): Promise<void> {
    await this.transact('readwrite', store => {
      store.delete(key)
    })
  }

  async clear(): Promise<void> {
    await this.transact('readwrite', store => {
      store.clear()
    })
  }

  /**
   * Runs `change` with the value at `key` (undefined if there's none), and resolves with what it
   * returns once the transaction commits. No other write to the key, even another tab's, comes between
   * the read and the write. `change` can't await anything.
   */
  async update<R>(key: string, change: (current: unknown, writer: ValueWriter) => R): Promise<R> {
    let result: R | undefined
    await this.transact('readwrite', store => {
      const request = store.get(key)
      request.onsuccess = () => {
        result = change(request.result, {
          put: value => store.put(value, key),
          delete: () => store.delete(key),
        })
      }
    })
    return result as R
  }

  /** Closes the connection for good, once the requests in progress have finished: later ones reject */
  close(): Promise<void> {
    return this.connection.close()
  }
}
