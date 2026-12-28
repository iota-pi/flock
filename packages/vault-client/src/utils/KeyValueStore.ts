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

  /** The values at several keys, in their order, read in one transaction. A missing one is undefined. */
  async getMany(keys: string[]): Promise<unknown[]> {
    const requests: IDBRequest<unknown>[] = []
    await this.transact('readonly', store => {
      for (const key of keys) {
        requests.push(store.get(key))
      }
    })
    return requests.map(({ result }) => result)
  }

  /** Every key and its value, in key order */
  async entries(): Promise<[key: string, value: unknown][]> {
    let keys: IDBValidKey[] = []
    const values = await this.transact<unknown[]>('readonly', store => {
      const request = store.getAllKeys()
      request.onsuccess = () => {
        keys = request.result
      }
      return store.getAll()
    })
    return (values ?? []).map((value, i) => [String(keys[i]), value])
  }

  async count(): Promise<number> {
    return await this.transact('readonly', store => store.count()) ?? 0
  }

  /** Removes the keys in `delete`, then stores the values in `put` under theirs, all in one transaction */
  async write(changes: { put?: Record<string, unknown>, delete?: string[] }): Promise<void> {
    await this.transact('readwrite', store => {
      for (const key of changes.delete ?? []) {
        store.delete(key)
      }
      for (const [key, value] of Object.entries(changes.put ?? {})) {
        store.put(value, key)
      }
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

  /**
   * Clears the store, then closes the connection even if that failed. It's for the page, which outlives
   * the sessions, so it clears with a store of its own that works whether or not the database exists. It
   * doesn't delete the database, because a tab that still has it open, such as a frozen one, would block that.
   */
  async clearAndClose(): Promise<void> {
    try {
      await this.transact('readwrite', store => {
        store.clear()
      })
    } finally {
      await this.close()
    }
  }

  /** Closes the connection for good, once the requests in progress have finished: later ones reject */
  close(): Promise<void> {
    return this.connection.close()
  }
}
