import { forceCloseDatabase, IDBDatabase as FakeIDBDatabase } from 'fake-indexeddb'

/** Runs `task`, returning the IndexedDB connections opened meanwhile */
export async function collectConnections(task: () => Promise<unknown>): Promise<IDBDatabase[]> {
  const connections: IDBDatabase[] = []
  const open = indexedDB.open.bind(indexedDB)
  const spy = vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
    const request = open(...args)
    request.addEventListener('success', () => connections.push(request.result))
    return request
  })
  try {
    await task()
  } finally {
    spy.mockRestore()
  }
  return connections
}

/**
 * Closes connections as the browser does after a storage fault or when the user clears the site's
 * data, firing their `close` events
 */
export function closeUnexpectedly(connections: IDBDatabase[]): void {
  for (const connection of connections) {
    forceCloseDatabase(connection as unknown as Parameters<typeof forceCloseDatabase>[0])
  }
}

export async function listDatabaseNames(): Promise<(string | undefined)[]> {
  return (await indexedDB.databases()).map(({ name }) => name)
}

/** Counts the transactions that commit from now on, each before anything waiting for it hears */
export function watchCommits(): { count: number } {
  const commits = { count: 0 }
  const { transaction: begin } = FakeIDBDatabase.prototype
  vi.spyOn(FakeIDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const transaction = begin.apply(this, args)
    transaction.addEventListener('complete', () => {
      commits.count += 1
    })
    return transaction
  })
  return commits
}

interface FakeTransaction {
  _execRequestAsync(request: { source: IDBObjectStore; operation: () => unknown }): IDBRequest
}

/**
 * A request on `store` that fails with `error`, as one does when the browser can't read or write its
 * files. fake-indexeddb gives the transaction an error with the same name, but not the message.
 */
export function failingRequest(store: IDBObjectStore, error: DOMException): IDBRequest {
  return (store.transaction as unknown as FakeTransaction)._execRequestAsync({
    source: store,
    operation: () => {
      throw error
    },
  })
}
