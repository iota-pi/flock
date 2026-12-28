import { isAbortError } from './abort'
import { createLogger } from './logger'
import { runStorageOperation } from './storageManager'

const log = createLogger('IndexedDBConnection')

/** What a request rejects with once its database closed for another tab, which deleted or upgraded it */
const YIELDED_DATABASE_MESSAGE = 'The database was closed because another tab is deleting or upgrading it'

export interface IndexedDBConnectionOptions {
  /** Names the database in errors, such as 'sync log database' */
  label: string
  /** Without it the database opens at its current version, or at 1 if it's new */
  version?: number
  /**
   * Without `version`: a store to add, at the next version, to a database that lacks it. localforage
   * does the same, and keeps several stores in one database, so it can leave one without this store.
   */
  requiredStore?: string
  /** Creates and removes stores, when the database is new, older than `version` or lacks `requiredStore` */
  upgrade: (db: IDBDatabase) => void
}

/**
 * A session's connection to one IndexedDB database, opened by `open` or the first `run`. It reopens
 * if the browser closes it, but never recreates a database that was deleted during the session
 * (docs/sync-design.md, "Local storage layout").
 */
export class IndexedDBConnection {
  private opening: Promise<IDBDatabase> | null = null
  private closing: Promise<void> | null = null
  /**
   * Why every request rejects, once `close` or a `versionchange` event has closed this for good, or
   * a reopen found the database gone. Transactions already running still finish.
   */
  private closedReason: string | null = null
  private hasOpened = false
  private readonly running = new Set<Promise<unknown>>()

  constructor(private readonly name: string, private readonly options: IndexedDBConnectionOptions) {}

  /** The open connection, opening one if there's none or the browser closed the last one */
  open(): Promise<IDBDatabase> {
    if (this.closedReason !== null) return Promise.reject(new Error(this.closedReason))
    if (this.opening) return this.opening

    const opening = this.connect()
    this.opening = opening
    opening.then(
      db => {
        // Fires only when the browser closes the connection, such as after a storage fault
        db.onclose = () => {
          log.warn(`The browser closed ${this.name}`)
          this.forget(opening)
        }
      },
      () => this.forget(opening),
    )
    return opening
  }

  /** Has the next request open a new connection, unless one has already replaced this one */
  private forget(connection: Promise<IDBDatabase>): void {
    if (this.opening === connection) this.opening = null
  }

  private connect(version = this.options.version): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.name, version)
      let isDeleted = false
      request.onupgradeneeded = event => {
        if (this.hasOpened && event.oldVersion === 0) {
          log.error(`${this.name} was deleted while in use`)
          isDeleted = true
          this.closedReason ??= this.deletedMessage
          // Which leaves no database behind
          request.transaction?.abort()
          return
        }
        this.options.upgrade(request.result)
      }
      request.onerror = () => reject(isDeleted ? new Error(this.deletedMessage) : request.error)
      request.onsuccess = () => {
        const db = request.result
        this.hasOpened = true
        const { requiredStore } = this.options
        if (requiredStore !== undefined && !db.objectStoreNames.contains(requiredStore)) {
          db.close()
          resolve(this.connect(db.version + 1))
          return
        }
        // Another tab is deleting the database, which an open connection would block, or its newer
        // build is upgrading it, after which this build can't open it
        db.onversionchange = event => {
          log.warn(`Closing ${this.name} for another tab`)
          // With `requiredStore`, an upgrade only adds a store, so the next request can reopen it
          if (requiredStore === undefined || event.newVersion === null) {
            this.closedReason ??= YIELDED_DATABASE_MESSAGE
          }
          db.close()
        }
        resolve(db)
      }
    })
  }

  private get deletedMessage(): string {
    return `The ${this.options.label} was deleted while this session was using it`
  }

  /**
   * Runs `task` in one transaction and resolves with its request's result, if it returns one, once
   * the transaction commits. A full disk is reported to the app. `task` can't await anything but the
   * transaction's own requests, or the transaction commits without the rest.
   */
  run<T = undefined>(
    stores: string | string[],
    mode: IDBTransactionMode,
    task: (transaction: IDBTransaction) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    const running = runStorageOperation(async () => this.commit(await this.begin(stores, mode), task))
    this.running.add(running)
    return running.finally(() => this.running.delete(running))
  }

  private async begin(stores: string | string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    const opening = this.open()
    const db = await opening
    try {
      return db.transaction(stores, mode)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error
      // The connection has closed, but its `close` event hasn't fired yet, or never will
      this.forget(opening)
      return (await this.open()).transaction(stores, mode)
    }
  }

  private commit<T>(
    transaction: IDBTransaction,
    task: (transaction: IDBTransaction) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      let request: IDBRequest<T> | void
      try {
        request = task(transaction)
      } catch (error) {
        reject(error)
        // Or the requests it made before it threw would still commit
        transaction.abort()
        return
      }
      // A failed request aborts its transaction, which then has the request's error
      transaction.onabort = () => {
        const { error } = transaction
        // The browser aborts what's in flight when it closes the connection. An AbortError would look
        // like a cancelled poll rather than a failed one (rule 4).
        reject(error && !isAbortError(error)
          ? error
          : new Error(`A ${this.options.label} transaction was aborted`, { cause: error }))
      }
      transaction.oncomplete = () => resolve(request?.result)
    })
  }

  /**
   * Closes the connection for good, once the transactions in progress have finished: requests after
   * this reject. An open connection would block the database's deletion.
   */
  close(): Promise<void> {
    this.closedReason ??= `The ${this.options.label} is closed`
    this.closing ??= (async () => {
      await Promise.allSettled(this.running)
      // If it failed to open, there's nothing to close
      await this.opening?.then(db => db.close(), () => {})
    })()
    return this.closing
  }
}
