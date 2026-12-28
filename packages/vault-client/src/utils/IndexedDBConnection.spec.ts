import { IDBDatabase as FakeIDBDatabase, IDBFactory } from 'fake-indexeddb'
import { isAbortError } from './abort'
import { deleteDatabase } from './deleteDatabase'
import * as storageManager from './storageManager'
import { closeUnexpectedly, collectConnections, failingRequest, listDatabaseNames, watchCommits } from '../worker/__test__/closedDatabase'
import { IndexedDBConnection } from './IndexedDBConnection'

const NAME = 'test-db'
const STORE = 'records'

describe('IndexedDBConnection', () => {
  const created: IndexedDBConnection[] = []
  let connection: IndexedDBConnection

  function create(version?: number): IndexedDBConnection {
    const result = new IndexedDBConnection(NAME, {
      label: 'test database',
      version,
      upgrade: db => {
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
      },
    })
    created.push(result)
    return result
  }

  const put = (value: string, key = 'a', target = connection) => target.run(STORE, 'readwrite', transaction => {
    transaction.objectStore(STORE).put(value, key)
  })
  const get = (key = 'a', target = connection) =>
    target.run<string | undefined>(STORE, 'readonly', transaction => transaction.objectStore(STORE).get(key))

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    connection = create()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(created.splice(0).map(each => each.close()))
  })

  describe('opening', () => {
    it('opens once, for the first request', async () => {
      const opened = await collectConnections(async () => {
        await Promise.all([put('1'), get(), connection.open()])
        await get()
      })
      expect(opened).toHaveLength(1)
    })

    it('opens at the current version without one, and upgrades an older database', async () => {
      await put('1')
      expect((await connection.open()).version).toBe(1)
      await connection.close()

      const newer = create(3)
      expect((await newer.open()).version).toBe(3)
      expect(await get('a', newer)).toBe('1')
      await newer.close()

      expect((await create().open()).version).toBe(3)
    })

    it('tries again after failing to open', async () => {
      vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
        throw new DOMException('Storage fault', 'UnknownError')
      })

      await expect(put('1')).rejects.toThrow('Storage fault')
      await put('2')
      expect(await get()).toBe('2')
    })
  })

  describe('running a transaction', () => {
    it.each<IDBTransactionMode>(['readwrite', 'readonly'])('resolves with the result once a %s one commits', async mode => {
      await put('1')
      const commits = watchCommits()

      const result = await connection.run(STORE, mode, transaction => transaction.objectStore(STORE).get('a'))
        .then(value => ({ value, committed: commits.count }))

      expect(result).toEqual({ value: '1', committed: 1 })
    })

    it.each<IDBTransactionMode>(['readwrite', 'readonly'])("rejects with a failed request's own error (%s)", async mode => {
      const running = connection.run(STORE, mode, transaction => (
        failingRequest(transaction.objectStore(STORE), new DOMException('Request failed', 'UnknownError'))
      ))
      await expect(running).rejects.toMatchObject({ name: 'UnknownError' })
    })

    it('rejects with what the task throws, storing nothing', async () => {
      const error = new Error('Task failed')
      await expect(connection.run(STORE, 'readwrite', transaction => {
        transaction.objectStore(STORE).put('1', 'a')
        throw error
      })).rejects.toBe(error)
      expect(await get()).toBeUndefined()
    })

    it.each([
      ['no error', null],
      ['an AbortError', new DOMException('The connection was closed', 'AbortError')],
    ])("doesn't report one aborted with %s as a cancelled poll", async (_, error) => {
      await put('1')

      const failure = await connection.run(STORE, 'readwrite', transaction => {
        transaction.objectStore(STORE).put('2', 'a')
        if (error) Object.defineProperty(transaction, 'error', { value: error })
        queueMicrotask(() => transaction.abort())
      }).catch((e: unknown) => e)

      expect(failure).toMatchObject({ name: 'Error', message: 'A test database transaction was aborted', cause: error })
      expect(isAbortError(failure)).toBe(false)
      expect(await get()).toBe('1')
    })
  })

  describe('when the disk is full', () => {
    const quotaError = () => new DOMException('The disk is full', 'QuotaExceededError')

    it.each<[string, () => Promise<unknown>]>([
      ['opening', () => {
        vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
          throw quotaError()
        })
        return put('1')
      }],
      ['starting a transaction', () => {
        vi.spyOn(FakeIDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
          throw quotaError()
        })
        return put('1')
      }],
      ['a request', () => connection.run(STORE, 'readwrite', transaction => {
        failingRequest(transaction.objectStore(STORE), quotaError())
      })],
      ['committing', () => connection.run(STORE, 'readwrite', transaction => {
        Object.defineProperty(transaction, 'error', { value: quotaError() })
        queueMicrotask(() => transaction.abort())
      })],
    ])('reports it once from %s, and rejects with it', async (_, operate) => {
      storageManager.resetQuotaExceededStatus()
      const reporter = vi.fn()
      const unregister = storageManager.registerQuotaReporter(reporter)
      const run = vi.spyOn(storageManager, 'runStorageOperation')
      try {
        await expect(operate()).rejects.toMatchObject({ name: 'QuotaExceededError' })
        expect(reporter).toHaveBeenCalledTimes(1)
        expect(run).toHaveBeenCalledTimes(1)
      } finally {
        unregister()
        storageManager.resetQuotaExceededStatus()
      }
    })
  })

  describe('closing', () => {
    it('waits for the transactions in progress, and rejects new ones meanwhile', async () => {
      await put('1')
      const commits = watchCommits()
      const committedAtClose: number[] = []
      const { close } = FakeIDBDatabase.prototype
      vi.spyOn(FakeIDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) {
        committedAtClose.push(commits.count)
        close.call(this)
      })

      const writing = [put('2'), put('3', 'b')]
      const closing = connection.close()
      await expect(get()).rejects.toThrow('The test database is closed')
      await closing

      expect(committedAtClose).toEqual([2])
      await Promise.all(writing)
      const next = create()
      expect([await get('a', next), await get('b', next)]).toEqual(['2', '3'])
    })

    it('finishes a request made before the database had opened', async () => {
      const writing = put('1')
      await connection.close()
      await writing
      expect(await get('a', create())).toBe('1')
    })

    it("doesn't wait for a transaction that failed", async () => {
      const failing = connection.run(STORE, 'readwrite', transaction => transaction.abort())
      const results = await Promise.allSettled([failing, connection.close()])
      expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
    })

    it('leaves nothing to block a deletion', async () => {
      await put('1')
      await connection.close()

      const onBlocked = vi.fn()
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(NAME)
        request.onblocked = onBlocked
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
      expect(onBlocked).not.toHaveBeenCalled()

      await expect(put('2')).rejects.toThrow('The test database is closed')
      await expect(connection.open()).rejects.toThrow('The test database is closed')
      expect(await listDatabaseNames()).not.toContain(NAME)
    })

    it('closes once, however often it is called', async () => {
      await put('1')
      const close = vi.spyOn(FakeIDBDatabase.prototype, 'close')

      const first = connection.close()
      expect(connection.close()).toBe(first)
      await first

      expect(close).toHaveBeenCalledTimes(1)
    })

    it('has nothing to close if the database never opened, or failed to', async () => {
      const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
        throw new DOMException('Storage fault', 'UnknownError')
      })
      await create().close()
      expect(open).not.toHaveBeenCalled()

      const results = await Promise.allSettled([connection.open(), connection.close()])
      expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
    })
  })

  describe('when another tab takes the database', () => {
    it('closes for a deletion once the request in progress has finished, and never reopens', async () => {
      await put('1')
      const reading = get()

      await deleteDatabase(NAME)

      expect(await reading).toBe('1')
      await expect(put('2')).rejects.toThrow('another tab')
      await expect(get()).rejects.toThrow('another tab')
      expect(await listDatabaseNames()).not.toContain(NAME)
      await expect(connection.close()).resolves.toBeUndefined()

      // A later session in this tab has its own connection
      const later = create()
      await put('3', 'a', later)
      expect(await get('a', later)).toBe('3')
      await expect(get()).rejects.toThrow('another tab')
    })

    it('closes for an upgrade', async () => {
      await put('1')
      const newer = create(1000)

      expect(await get('a', newer)).toBe('1')
      await expect(get()).rejects.toThrow('another tab')
    })
  })

  describe('with a required store', () => {
    const OTHER = 'others'

    function createRequiring(requiredStore: string): IndexedDBConnection {
      const result = new IndexedDBConnection(NAME, {
        label: 'test database',
        requiredStore,
        upgrade: db => {
          db.createObjectStore(requiredStore)
        },
      })
      created.push(result)
      return result
    }

    it('creates it in a new database, and leaves the version of one that has it', async () => {
      const first = createRequiring(STORE)
      await put('1', 'a', first)
      expect((await first.open()).version).toBe(1)

      const second = createRequiring(STORE)
      expect(await get('a', second)).toBe('1')
      expect((await second.open()).version).toBe(1)
    })

    it('adds it to a database without it, whose connections reopen', async () => {
      const first = createRequiring(STORE)
      await put('1', 'a', first)

      const others = [createRequiring(OTHER), createRequiring(OTHER)]
      const counts = others.map(each => each.run(OTHER, 'readonly', transaction => transaction.objectStore(OTHER).count()))
      expect(await Promise.all(counts)).toEqual([0, 0])

      expect((await others[0].open()).version).toBe(2)
      expect(await get('a', first)).toBe('1')
    })

    it('never recreates the database if it is deleted after an upgrade', async () => {
      const first = createRequiring(STORE)
      await put('1', 'a', first)
      await createRequiring(OTHER).open()
      await deleteDatabase(NAME)

      await expect(get('a', first)).rejects.toThrow('deleted')
      expect(await listDatabaseNames()).not.toContain(NAME)
    })

    it('closes for good for a deletion', async () => {
      const first = createRequiring(STORE)
      await put('1', 'a', first)
      await deleteDatabase(NAME)

      await expect(get('a', first)).rejects.toThrow('another tab')
      expect(await listDatabaseNames()).not.toContain(NAME)
    })
  })

  describe('when the connection closes unexpectedly', () => {
    let connections: IDBDatabase[]

    beforeEach(async () => {
      connections = await collectConnections(() => put('1'))
    })

    const closes: [string, () => void][] = [
      ['its close event fired', () => closeUnexpectedly(connections)],
      // An ordinary close fires no event, so the next transaction finds the connection closed
      ['no close event fired', () => connections.forEach(each => each.close())],
    ]

    it.each(closes)('reopens once for the next requests after %s, keeping the records', async (_, closeConnections) => {
      closeConnections()

      const reopened = await collectConnections(async () => {
        await Promise.all([put('2', 'b'), put('3', 'c')])
        expect([await get('a'), await get('b'), await get('c')]).toEqual(['1', '2', '3'])
      })
      expect(reopened).toHaveLength(1)
    })

    it('keeps the new connection when the old one fires its close event late', async () => {
      connections[0].close()
      await get()

      const reopened = await collectConnections(async () => {
        closeUnexpectedly(connections)
        await get()
      })
      expect(reopened).toHaveLength(0)
    })

    it('tries again after a reopen fails', async () => {
      closeUnexpectedly(connections)
      vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
        throw new DOMException('Storage fault', 'UnknownError')
      })

      await expect(get()).rejects.toThrow('Storage fault')
      expect(await get()).toBe('1')
    })

    it.each(closes)('rejects for good if the database is gone after %s, leaving no new one', async (_, closeConnections) => {
      closeConnections()
      await deleteDatabase(NAME)

      for (const result of await Promise.allSettled([put('2'), get()])) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { name: 'Error', message: 'The test database was deleted while this session was using it' },
        })
      }
      await expect(get()).rejects.toThrow('deleted')
      expect(await listDatabaseNames()).not.toContain(NAME)

      // The next session's new database isn't this one's to use
      const next = create()
      await put('3', 'a', next)
      await expect(get()).rejects.toThrow('deleted')
      expect(await get('a', next)).toBe('3')
    })

    it('still closes for good for another tab after reopening', async () => {
      closeUnexpectedly(connections)
      await get()
      await deleteDatabase(NAME)

      await expect(get()).rejects.toThrow('another tab')
      expect(await listDatabaseNames()).not.toContain(NAME)
    })

    it('stays closed if it was closed first', async () => {
      await connection.close()
      closeUnexpectedly(connections)

      await expect(get()).rejects.toThrow('The test database is closed')
    })

    it('stays closed if it had closed for another tab first', async () => {
      await deleteDatabase(NAME)
      closeUnexpectedly(connections)

      await expect(get()).rejects.toThrow('another tab')
      expect(await listDatabaseNames()).not.toContain(NAME)
    })
  })
})
