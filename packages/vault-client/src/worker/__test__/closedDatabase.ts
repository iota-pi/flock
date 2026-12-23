import { forceCloseDatabase } from 'fake-indexeddb'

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
