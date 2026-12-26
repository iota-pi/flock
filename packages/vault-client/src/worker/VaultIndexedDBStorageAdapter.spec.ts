import {
  IDBDatabase as FakeIDBDatabase,
  IDBFactory,
  IDBKeyRange as FakeIDBKeyRange,
  IDBObjectStore as FakeIDBObjectStore,
} from 'fake-indexeddb'
import type { StorageKey } from './LocalDocs'
import { deleteDatabase } from '../utils/deleteDatabase'
import * as storageManager from '../utils/storageManager'
import { failingRequest, listDatabaseNames, watchCommits } from './__test__/closedDatabase'
import { readChunk } from './__test__/docStorageHarness'
import { VaultIndexedDBStorageAdapter, type RecordCodec } from './VaultIndexedDBStorageAdapter'

const delay = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

/** Reverses the bytes and awaits a timer on both sides, as a cipher would await WebCrypto */
function createSlowCodec(): RecordCodec {
  return {
    encode: async (key, bytes) => {
      await delay()
      return { key, sealed: Uint8Array.from(bytes).reverse() }
    },
    decode: async (_key, record) => {
      await delay()
      const sealed = (record as { sealed?: Uint8Array }).sealed
      if (!sealed) throw new Error('unreadable record')
      return Uint8Array.from(sealed).reverse()
    },
  }
}

function listStores(name: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => {
      const stores = Array.from(request.result.objectStoreNames)
      const { version } = request.result
      request.result.close()
      resolve([`v${version}`, ...stores])
    }
    request.onerror = () => reject(request.error)
  })
}

describe('VaultIndexedDBStorageAdapter', () => {
  const originalIndexedDB = globalThis.indexedDB
  const originalKeyRange = globalThis.IDBKeyRange
  const adapters: VaultIndexedDBStorageAdapter[] = []

  const create = (...args: ConstructorParameters<typeof VaultIndexedDBStorageAdapter>) => {
    const adapter = new VaultIndexedDBStorageAdapter(...args)
    adapters.push(adapter)
    return adapter
  }

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    globalThis.IDBKeyRange = FakeIDBKeyRange as typeof IDBKeyRange
  })

  afterEach(async () => {
    await Promise.all(adapters.splice(0).map(adapter => adapter.close()))
    globalThis.indexedDB = originalIndexedDB
    globalThis.IDBKeyRange = originalKeyRange
  })

  it('stores plaintext records as { key, binary } by default', async () => {
    const adapter = create('plain-db')
    await adapter.save(['doc', 'snapshot', 'a'], new Uint8Array([1, 2, 3]))
    expect(await readChunk(adapter, ['doc', 'snapshot', 'a'])).toEqual(new Uint8Array([1, 2, 3]))
    await adapter.close()

    const raw = await new Promise<unknown>((resolve, reject) => {
      const request = indexedDB.open('plain-db')
      request.onsuccess = () => {
        const get = request.result.transaction('documents').objectStore('documents').get(['doc', 'snapshot', 'a'])
        get.onsuccess = () => {
          request.result.close()
          resolve(get.result)
        }
        get.onerror = () => reject(get.error)
      }
    })
    expect(raw).toEqual({ key: ['doc', 'snapshot', 'a'], binary: new Uint8Array([1, 2, 3]) })
  })

  it('round trips through a codec in loadRange and has', async () => {
    const decode = vi.fn(createSlowCodec().decode)
    const adapter = create('sealed-db', { version: 1, extraStores: ['meta'], codec: { ...createSlowCodec(), decode } })

    await adapter.save(['doc', 'incremental', '1'], new Uint8Array([1, 2]))
    await adapter.save(['doc', 'incremental', '2'], new Uint8Array([3, 4]))
    await adapter.save(['other', 'snapshot', '1'], new Uint8Array([9]))

    expect(await readChunk(adapter, ['doc', 'incremental', '1'])).toEqual(new Uint8Array([1, 2]))
    expect(await readChunk(adapter, ['missing'])).toBeUndefined()
    expect(await adapter.loadRange(['doc'])).toEqual([
      { key: ['doc', 'incremental', '1'], data: new Uint8Array([1, 2]) },
      { key: ['doc', 'incremental', '2'], data: new Uint8Array([3, 4]) },
    ])

    decode.mockClear()
    expect(await adapter.has(['doc'])).toBe(true)
    expect(await adapter.has(['nothing'])).toBe(false)
    expect(decode).not.toHaveBeenCalled()
  })

  it('raises no TransactionInactiveError when the codec awaits timers', async () => {
    const adapter = create('slow-db', { version: 1, extraStores: ['meta'], codec: createSlowCodec() })
    const keys: StorageKey[] = Array.from({ length: 5 }, (_, i) => ['doc', 'incremental', `${i}`])

    await Promise.all(keys.map((key, i) => adapter.save(key, new Uint8Array([i]))))
    await expect(Promise.all(keys.map(key => readChunk(adapter, key)))).resolves.toHaveLength(5)
    await expect(adapter.loadRange(['doc'])).resolves.toHaveLength(5)
    await expect(adapter.loadPage(undefined, 2)).resolves.toHaveLength(2)
  })

  it('throws from loadRange when a record fails to decode, and reports it', async () => {
    const onOpenFailure = vi.fn()
    const writer = create('corrupt-db', { version: 1, extraStores: ['meta'] })
    await writer.save(['doc', 'snapshot', 'bad'], new Uint8Array([1]))
    await writer.close()

    const adapter = create('corrupt-db', { version: 1, extraStores: ['meta'], codec: createSlowCodec(), onOpenFailure })
    await expect(adapter.loadRange(['doc'])).rejects.toThrow('unreadable record')
    expect(onOpenFailure).toHaveBeenCalledTimes(1)
    expect(onOpenFailure).toHaveBeenCalledWith(['doc', 'snapshot', 'bad'], expect.any(Error))
  })

  describe('when the disk is full', () => {
    const KEY = ['doc', 'snapshot', 'a']
    const reporter = vi.fn()
    let unregister: () => void

    beforeEach(() => {
      storageManager.resetQuotaExceededStatus()
      reporter.mockClear()
      unregister = storageManager.registerQuotaReporter(reporter)
    })

    afterEach(() => {
      unregister()
      vi.restoreAllMocks()
    })

    it.each<[string, (adapter: VaultIndexedDBStorageAdapter) => Promise<unknown>]>([
      ['save', adapter => adapter.save(KEY, new Uint8Array([1]))],
      ['remove', adapter => adapter.remove(KEY)],
      ['loadRange', adapter => adapter.loadRange(['doc'])],
      ['removeRange', adapter => adapter.removeRange(['doc'])],
      ['has', adapter => adapter.has(['doc'])],
    ])('reports it once from %s, and rejects', async (_, operate) => {
      const adapter = create('full-db')
      await adapter.save(KEY, new Uint8Array([1]))
      const run = vi.spyOn(storageManager, 'runStorageOperation')
      vi.spyOn(FakeIDBDatabase.prototype, 'transaction').mockImplementation(() => {
        throw new DOMException('The disk is full', 'QuotaExceededError')
      })

      await expect(operate(adapter)).rejects.toThrow('The disk is full')

      expect(reporter).toHaveBeenCalledTimes(1)
      expect(run).toHaveBeenCalledTimes(1)
    })
  })

  it('creates the document and meta stores at the given version', async () => {
    const adapter = create('versioned-db', { version: 1, extraStores: ['meta'] })
    await adapter.save(['a'], new Uint8Array([1]))
    await adapter.close()
    expect(await listStores('versioned-db')).toEqual(['v1', 'documents', 'meta'])
  })

  it('stores meta values, and addMeta rejects a key that exists', async () => {
    const adapter = create('meta-db', { version: 1, extraStores: ['meta'] })
    expect(await adapter.getMeta('upgradedAt')).toBeUndefined()

    await adapter.addMeta('dsk', { kver: '2' })
    await expect(adapter.addMeta('dsk', { kver: '3' })).rejects.toMatchObject({ name: 'ConstraintError' })
    expect(await adapter.getMeta('dsk')).toEqual({ kver: '2' })

    await adapter.putMeta('dsk', { kver: '3' })
    expect(await adapter.getMeta('dsk')).toEqual({ kver: '3' })
  })

  it('doesn\'t block another tab deleting the database, or recreate it afterwards', async () => {
    const adapter = create('deleted-db')
    await adapter.save(['doc', 'snapshot'], new Uint8Array([1]))
    const loading = readChunk(adapter, ['doc', 'snapshot'])

    await deleteDatabase('deleted-db')

    expect(await loading).toEqual(new Uint8Array([1]))
    await expect(adapter.save(['doc', 'snapshot'], new Uint8Array([2]))).rejects.toThrow('another tab')
    await expect(adapter.has(['doc'])).rejects.toThrow('another tab')
    await adapter.close()
    expect(await listDatabaseNames()).not.toContain('deleted-db')
  })

  it('lets only one of two racing addMeta calls win', async () => {
    const adapter = create('race-db', { version: 1, extraStores: ['meta'] })
    const results = await Promise.allSettled([adapter.addMeta('dsk', 'first'), adapter.addMeta('dsk', 'second')])
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
  })

  it('pages through chunks with an exclusive lower bound', async () => {
    const adapter = create('page-db', { version: 1, extraStores: ['meta'], codec: createSlowCodec() })
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      await adapter.save([id, 'snapshot'], new Uint8Array([id.charCodeAt(0)]))
    }

    const first = await adapter.loadPage(undefined, 2)
    expect(first.map(chunk => chunk.key)).toEqual([['a', 'snapshot'], ['b', 'snapshot']])
    const second = await adapter.loadPage(first[1].key, 2)
    expect(second.map(chunk => chunk.key)).toEqual([['c', 'snapshot'], ['d', 'snapshot']])
    expect(second[0].data).toEqual(new Uint8Array(['c'.charCodeAt(0)]))
    const last = await adapter.loadPage(second[1].key, 2)
    expect(last.map(chunk => chunk.key)).toEqual([['e', 'snapshot']])
    expect(await adapter.loadPage(last[0].key, 2)).toEqual([])
  })

  it('opens its database straight away, and tries again if that fails', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      throw new DOMException('Storage fault', 'UnknownError')
    })
    const adapter = create('eager-db')
    expect(open).toHaveBeenCalledTimes(1)
    await delay()

    await adapter.save(['doc', 'snapshot'], new Uint8Array([1]))
    expect(await readChunk(adapter, ['doc', 'snapshot'])).toEqual(new Uint8Array([1]))
    expect(open).toHaveBeenCalledTimes(2)
  })

  it.each<[string, (adapter: VaultIndexedDBStorageAdapter) => Promise<void>, number]>([
    ['save', adapter => adapter.save(['doc', 'b'], new Uint8Array([2])), 2],
    ['remove', adapter => adapter.remove(['doc', 'a']), 0],
    ['removeRange', adapter => adapter.removeRange(['doc']), 0],
  ])('resolves %s only once it commits', async (_, operate, remaining) => {
    const adapter = create('commit-db')
    await adapter.save(['doc', 'a'], new Uint8Array([1]))
    const commits = watchCommits()

    const committed = await operate(adapter).then(() => commits.count)

    expect(committed).toBe(1)
    expect(await adapter.loadRange(['doc'])).toHaveLength(remaining)
  })

  it('looks for any chunk at all when given an empty prefix', async () => {
    const adapter = create('empty-prefix-db')
    expect(await adapter.has([])).toBe(false)
    await adapter.save(['doc', 'snapshot'], new Uint8Array([1]))
    expect(await adapter.has([])).toBe(true)
  })

  it("checks for a chunk with openCursor where there's no openKeyCursor", async () => {
    const adapter = create('no-key-cursor-db')
    await adapter.save(['doc', 'snapshot'], new Uint8Array([1]))
    const { openKeyCursor } = FakeIDBObjectStore.prototype
    const openCursor = vi.spyOn(FakeIDBObjectStore.prototype, 'openCursor')
    Object.assign(FakeIDBObjectStore.prototype, { openKeyCursor: undefined })
    try {
      expect(await adapter.has(['doc'])).toBe(true)
      expect(await adapter.has(['other'])).toBe(false)
      expect(openCursor).toHaveBeenCalledTimes(2)
    } finally {
      Object.assign(FakeIDBObjectStore.prototype, { openKeyCursor })
    }
  })

  it.each<[string, 'openCursor' | 'openKeyCursor', (adapter: VaultIndexedDBStorageAdapter) => Promise<unknown>]>([
    ['loadRange', 'openCursor', adapter => adapter.loadRange(['doc'])],
    ['has', 'openKeyCursor', adapter => adapter.has(['doc'])],
  ])("rejects %s with its cursor's error", async (_, method, operate) => {
    const adapter = create('cursor-db')
    await adapter.save(['doc', 'snapshot'], new Uint8Array([1]))
    vi.spyOn(FakeIDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore) {
      return failingRequest(this, new DOMException('Cursor failed', 'UnknownError'))
    })

    await expect(operate(adapter)).rejects.toMatchObject({ name: 'UnknownError' })
  })
})
