import { forceCloseDatabase, IDBFactory } from 'fake-indexeddb'
import { clearSyncLogStorage, getSyncLogDatabaseName, SYNC_LOG_STORES } from '../../shared/syncLogStorage'
import { isAbortError } from '../../utils/abort'
import { SyncLogDatabase } from './SyncLogDatabase'

describe('SyncLogDatabase', () => {
  let database: SyncLogDatabase

  /** Runs `task`, returning the connections opened meanwhile */
  async function collectConnections(task: () => Promise<unknown>): Promise<IDBDatabase[]> {
    const connections: IDBDatabase[] = []
    const open = indexedDB.open.bind(indexedDB)
    const spy = vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
      const request = open(...args)
      request.addEventListener('success', () => connections.push(request.result))
      return request
    })
    await task()
    spy.mockRestore()
    return connections
  }

  /** Closes a connection as the browser does after a storage fault, firing its `close` event */
  function closeUnexpectedly(connection: IDBDatabase): void {
    forceCloseDatabase(connection as unknown as Parameters<typeof forceCloseDatabase>[0])
  }

  async function listDatabaseNames(): Promise<(string | undefined)[]> {
    return (await indexedDB.databases()).map(db => db.name)
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    database = new SyncLogDatabase('account-1')
  })

  afterEach(async () => {
    await database.close()
  })

  it('upgrades a database an older build created, keeping its records', async () => {
    const name = getSyncLogDatabaseName('account-1')
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 1)
      request.onupgradeneeded = () => {
        for (const store of ['outbox', 'parked', 'first-start', 'snapshot-rechecks', 'unconfirmed-pulls']) {
          request.result.createObjectStore(store, { keyPath: store === 'parked' ? 'seq' : 'itemId' })
        }
      }
      request.onsuccess = () => {
        const db = request.result
        const transaction = db.transaction('outbox', 'readwrite')
        transaction.objectStore('outbox').put({ itemId: 'item-1', tick: 1 })
        transaction.oncomplete = () => {
          db.close()
          resolve()
        }
      }
      request.onerror = () => reject(request.error)
    })

    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1', baseVersion: 2 })

    expect(await database.getAll(SYNC_LOG_STORES.items)).toEqual([{ itemId: 'item-1', baseVersion: 2 }])
    let kept: unknown[] = []
    await database.migrateFromReserved(SYNC_LOG_STORES.outbox, SYNC_LOG_STORES.items, outbox => {
      const request = outbox.getAll()
      request.onsuccess = () => {
        kept = request.result
      }
    })
    expect(kept).toEqual([{ itemId: 'item-1', tick: 1 }])
    await database.close()
    const storeNames = await new Promise<string[]>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => {
        const names = Array.from(request.result.objectStoreNames)
        request.result.close()
        resolve(names)
      }
      request.onerror = () => reject(request.error)
    })
    expect(storeNames).not.toContain('snapshot-rechecks')
    expect(storeNames).toEqual(expect.arrayContaining(Object.values(SYNC_LOG_STORES)))
  })

  it('creates only the stores in use for a new database', async () => {
    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1' })
    await database.close()
    const storeNames = await new Promise<string[]>((resolve, reject) => {
      const request = indexedDB.open(getSyncLogDatabaseName('account-1'))
      request.onsuccess = () => {
        const names = Array.from(request.result.objectStoreNames)
        request.result.close()
        resolve(names)
      }
      request.onerror = () => reject(request.error)
    })
    expect(storeNames.sort()).toEqual([SYNC_LOG_STORES.items, SYNC_LOG_STORES.parked].sort())
  })

  it("doesn't run a migration from a reserved store the database lacks", async () => {
    const task = vi.fn()

    expect(await database.migrateFromReserved(SYNC_LOG_STORES.outbox, SYNC_LOG_STORES.items, task)).toBe(false)
    expect(task).not.toHaveBeenCalled()
  })

  it('stores records by item, and parked entries by seq', async () => {
    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1', baseVersion: 1 })
    await database.put(SYNC_LOG_STORES.parked, { seq: 7, itemId: 'item-1' })

    expect(await database.get(SYNC_LOG_STORES.items, 'item-1')).toEqual({ itemId: 'item-1', baseVersion: 1 })
    expect(await database.getAll(SYNC_LOG_STORES.parked)).toEqual([{ seq: 7, itemId: 'item-1' }])
  })

  it('counts pending items without staying open', async () => {
    await database.put(
      SYNC_LOG_STORES.items,
      { itemId: 'item-1', pending: { tick: 1, createdAt: 0 } },
      { itemId: 'item-2', pending: { tick: 2, createdAt: 0 } },
      { itemId: 'item-3', dirty: true },
    )

    expect(await SyncLogDatabase.countPending('account-1')).toBe(2)
  })

  it('lets local data cleanup delete it while a connection is open', async () => {
    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1' })

    await clearSyncLogStorage('account-1')

    const names = (await indexedDB.databases()).map(db => db.name)
    expect(names).not.toContain(getSyncLogDatabaseName('account-1'))
  })

  it('stays closed once another tab deletes the database, rather than recreating it', async () => {
    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1' })
    await clearSyncLogStorage('account-1')

    await expect(database.put(SYNC_LOG_STORES.items, { itemId: 'item-2' })).rejects.toThrow('another tab')
    await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('another tab')

    const names = (await indexedDB.databases()).map(db => db.name)
    expect(names).not.toContain(getSyncLogDatabaseName('account-1'))
    await expect(database.close()).resolves.toBeUndefined()

    // A later session in this tab has its own connection
    const later = new SyncLogDatabase('account-1')
    await later.put(SYNC_LOG_STORES.items, { itemId: 'item-3' })
    expect(await later.getAll(SYNC_LOG_STORES.items)).toEqual([{ itemId: 'item-3' }])
    await later.close()
  })

  it('lets a request in progress finish when another tab deletes the database', async () => {
    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1' })
    const reading = database.getAll(SYNC_LOG_STORES.items)
    const deleting = clearSyncLogStorage('account-1')

    expect(await reading).toEqual([{ itemId: 'item-1' }])
    await deleting
  })

  it('stays closed once a newer build in another tab upgrades the database', async () => {
    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1' })
    const newer = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(getSyncLogDatabaseName('account-1'), 1000)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })

    await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('another tab')
    newer.close()
  })

  it('rejects requests once closed, rather than recreating a database cleanup deleted', async () => {
    await database.put(SYNC_LOG_STORES.items, { itemId: 'item-1' })
    await database.close()
    await clearSyncLogStorage('account-1')

    await expect(database.put(SYNC_LOG_STORES.items, { itemId: 'item-2' })).rejects.toThrow('closed')
    await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('closed')
    const names = (await indexedDB.databases()).map(db => db.name)
    expect(names).not.toContain(getSyncLogDatabaseName('account-1'))
  })

  describe('when the browser closes the connection unexpectedly', () => {
    let connection: IDBDatabase

    beforeEach(async () => {
      [connection] = await collectConnections(
        () => database.put(SYNC_LOG_STORES.items, { itemId: 'item-1' }),
      )
    })

    it('reopens on the next request, keeping its records', async () => {
      closeUnexpectedly(connection)

      const reopened = await collectConnections(async () => {
        await database.put(SYNC_LOG_STORES.items, { itemId: 'item-2' })
        expect(await database.getAll(SYNC_LOG_STORES.items)).toEqual([{ itemId: 'item-1' }, { itemId: 'item-2' }])
      })
      expect(reopened).toHaveLength(1)
    })

    it('reopens when a request finds the connection closed before its close event', async () => {
      // An ordinary close fires no event
      connection.close()

      expect(await database.getAll(SYNC_LOG_STORES.items)).toEqual([{ itemId: 'item-1' }])
      expect(
        await database.migrateFromReserved(SYNC_LOG_STORES.outbox, SYNC_LOG_STORES.items, vi.fn())
      ).toBe(false)
    })

    it('keeps the new connection when the old one fires its close event late', async () => {
      connection.close()
      await database.getAll(SYNC_LOG_STORES.items)

      const reopened = await collectConnections(async () => {
        closeUnexpectedly(connection)
        await database.getAll(SYNC_LOG_STORES.items)
      })
      expect(reopened).toHaveLength(0)
    })

    it('still closes for another tab after reopening', async () => {
      closeUnexpectedly(connection)
      await database.getAll(SYNC_LOG_STORES.items)
      await clearSyncLogStorage('account-1')

      await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('another tab')
      expect(await listDatabaseNames()).not.toContain(getSyncLogDatabaseName('account-1'))
    })

    it('stays closed if the database is gone, rather than creating an empty one', async () => {
      closeUnexpectedly(connection)
      await clearSyncLogStorage('account-1')

      const requests = [
        database.getAll(SYNC_LOG_STORES.items),
        database.put(SYNC_LOG_STORES.items, { itemId: 'item-2' }),
      ]
      for (const result of await Promise.allSettled(requests)) {
        expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('deleted') } })
      }
      await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('deleted')
      expect(await listDatabaseNames()).not.toContain(getSyncLogDatabaseName('account-1'))
    })

    it('tries again after a reopen fails', async () => {
      closeUnexpectedly(connection)
      vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
        throw new DOMException('Storage fault', 'UnknownError')
      })

      await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('Storage fault')
      expect(await database.getAll(SYNC_LOG_STORES.items)).toEqual([{ itemId: 'item-1' }])
    })

    it.each([
      ['no error', null],
      ['an AbortError', new DOMException('The connection was closed', 'AbortError')],
    ])("doesn't report a transaction aborted with %s as a cancelled poll", async (_, error) => {
      const begin = connection.transaction.bind(connection)
      vi.spyOn(connection, 'transaction').mockImplementationOnce((...args) => {
        const transaction = begin(...args)
        if (error) Object.defineProperty(transaction, 'error', { value: error })
        queueMicrotask(() => transaction.abort())
        return transaction
      })

      const failure = await database.put(SYNC_LOG_STORES.items, { itemId: 'item-2' }).catch((e: unknown) => e)
      expect(failure).toBeInstanceOf(Error)
      expect(isAbortError(failure)).toBe(false)
      expect(await database.getAll(SYNC_LOG_STORES.items)).toEqual([{ itemId: 'item-1' }])
    })

    it("rejects with a failed request's own error", async () => {
      const begin = connection.transaction.bind(connection)
      vi.spyOn(connection, 'transaction').mockImplementationOnce((...args) => {
        const transaction = begin(...args)
        transaction.objectStore(SYNC_LOG_STORES.items).add({ itemId: 'item-1' })
        return transaction
      })

      await expect(database.put(SYNC_LOG_STORES.items, { itemId: 'item-2' }))
        .rejects.toMatchObject({ name: 'ConstraintError' })
    })

    it('stays closed if it was closed first', async () => {
      await database.close()
      closeUnexpectedly(connection)

      await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('is closed')
    })

    it('stays closed if it had closed for another tab first', async () => {
      await clearSyncLogStorage('account-1')
      closeUnexpectedly(connection)

      await expect(database.getAll(SYNC_LOG_STORES.items)).rejects.toThrow('another tab')
      expect(await listDatabaseNames()).not.toContain(getSyncLogDatabaseName('account-1'))
    })
  })
})
