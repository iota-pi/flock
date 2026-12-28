import { IDBFactory, IDBKeyRange as FakeIDBKeyRange, IDBObjectStore as FakeIDBObjectStore } from 'fake-indexeddb'
import { deleteDatabase } from '../utils/deleteDatabase'
import type { KeyValueStore } from '../utils/KeyValueStore'
import { closeUnexpectedly, collectConnections, failingRequest, listDatabaseNames } from '../worker/__test__/closedDatabase'
import { loadLocalForage } from '../worker/__test__/realLocalForage'
import { createTestLocalCipher } from '../worker/__test__/testUtils'
import type { AutomergeIndexDocument } from '../worker/docStore/AutomergeDocStore'
import type { LocalCipher } from '../worker/localEncryption/LocalCipher'
import { IndexStore } from '../worker/stores/IndexStore'
import { LastSyncedStore } from '../worker/stores/LastSyncedStore'
import { LogCursorStore } from '../worker/stores/LogCursorStore'
import { clearSyncMetadataStorage, createSyncMetadataStore } from './syncMetadataStorage'

const accountId = 'account-1'
// Never change these: devices have their item index stored under them
const NAME = 'test-vault-sync-metadata-account-1'
const STORE = 'sync-metadata'

function createIndex(itemId: string, tombstoneId: string): AutomergeIndexDocument {
  return {
    accountId, itemIds: [itemId], tombstoneIds: [tombstoneId], metadata: { sort: 'name' }, lastManifestSyncTime: 5,
  } as unknown as AutomergeIndexDocument
}

describe('the sync metadata database', () => {
  const created: KeyValueStore[] = []

  /** A session's store, as in a tab of its own */
  function openSession(): KeyValueStore {
    const store = createSyncMetadataStore(accountId)
    created.push(store)
    return store
  }

  /** An older build's store, in a worker of its own */
  function openOldBuild(): LocalForage {
    return loadLocalForage().createInstance({ name: NAME, storeName: STORE })
  }

  async function readVersion(): Promise<number | undefined> {
    return (await indexedDB.databases()).find(({ name }) => name === NAME)?.version
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange)
  })

  afterEach(async () => {
    await Promise.all(created.splice(0).map(store => store.close()))
  })

  describe('shared with builds that used localforage', () => {
    const before = createIndex('item-1', 'deleted-1')
    const after = createIndex('item-2', 'deleted-2')
    let cipher: LocalCipher

    beforeEach(async () => {
      cipher = await createTestLocalCipher(accountId)
    })

    /** Writes every value the engine keeps, as an older build did, starting with the index of `doc` */
    async function writeWithOldBuild(old: LocalForage, doc: AutomergeIndexDocument, n: number): Promise<void> {
      const sealed = await cipher.seal({ store: 'index' }, new TextEncoder().encode(JSON.stringify(doc)))
      await old.setItem('indexDocSealed', sealed)
      await old.setItem('indexDoc', doc)
      await old.setItem('logCursor', n)
      await old.setItem('logLastPullAt', n + 1)
      await old.setItem('lastSyncedAt', n + 2)
    }

    async function expectReadByOldBuild(old: LocalForage, doc: AutomergeIndexDocument, n: number): Promise<void> {
      const bytes = await cipher.open({ store: 'index' }, await old.getItem('indexDocSealed'))
      expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(doc)
      expect(await old.getItem('indexDoc')).toEqual(doc)
      expect(await old.getItem('logCursor')).toBe(n)
      expect(await old.getItem('logLastPullAt')).toBe(n + 1)
      expect(await old.getItem('lastSyncedAt')).toBe(n + 2)
    }

    async function write(store: KeyValueStore, doc: AutomergeIndexDocument, n: number): Promise<void> {
      await new IndexStore(store, { cipher }).saveIndex(doc)
      await new IndexStore(store).saveIndex(doc)
      await new LogCursorStore(store).save({ cursor: n, lastPullAt: n + 1 })
      await new LastSyncedStore(store).save(n + 2)
    }

    async function expectRead(store: KeyValueStore, doc: AutomergeIndexDocument, n: number): Promise<void> {
      expect(await new IndexStore(store, { cipher }).getIndex()).toEqual(doc)
      expect(await new IndexStore(store).getIndex()).toEqual(doc)
      expect(await new LogCursorStore(store).load()).toEqual({ cursor: n, lastPullAt: n + 1 })
      expect(await new LastSyncedStore(store).load()).toBe(n + 2)
    }

    it('reads and changes a database that localforage created, which it then reads, at the same version', async () => {
      const old = openOldBuild()
      await writeWithOldBuild(old, before, 10)
      expect(old.driver()).toBe(old.INDEXEDDB)
      const version = await readVersion()

      const store = openSession()
      await expectRead(store, before, 10)
      await write(store, after, 20)

      await expectReadByOldBuild(old, after, 20)
      // As after a rollback
      await expectReadByOldBuild(openOldBuild(), after, 20)
      expect(await readVersion()).toBe(version)
    })

    it('creates a database that localforage reads and changes, at the same version', async () => {
      const store = openSession()
      await write(store, before, 10)
      expect(await readVersion()).toBe(1)

      const old = openOldBuild()
      await expectReadByOldBuild(old, before, 10)
      await writeWithOldBuild(old, after, 20)

      await expectRead(store, after, 20)
      await expectRead(openSession(), after, 20)
      expect(await readVersion()).toBe(1)
    })

    it('reads a cursor rewound by either as one that has never caught up', async () => {
      const old = openOldBuild()
      const store = openSession()
      await write(store, before, 10)
      await new LogCursorStore(store).save({ cursor: 0, lastPullAt: null })
      expect(await old.getItem('logCursor')).toBe(0)
      expect(await old.getItem('logLastPullAt')).toBeNull()

      await writeWithOldBuild(old, before, 10)
      await old.removeItem('logLastPullAt')
      await old.setItem('logCursor', 0)
      expect(await new LogCursorStore(store).load()).toEqual({ cursor: 0, lastPullAt: null })
    })
  })

  describe('when a session\'s connection closes', () => {
    let store: KeyValueStore
    let connections: IDBDatabase[]

    beforeEach(async () => {
      connections = await collectConnections(async () => {
        store = openSession()
        await store.write({ put: { key: 'value' } })
      })
    })

    it('reopens a database that is still there', async () => {
      closeUnexpectedly(connections)

      expect(await store.get('key')).toBe('value')
      await store.write({ put: { other: 1 } })
      expect(await store.entries()).toEqual([['key', 'value'], ['other', 1]])
    })

    it.each([
      ['closing unexpectedly', () => closeUnexpectedly(connections)],
      // The deletion's versionchange event closes the connection instead
      ['yielding to the deletion', () => {}],
    ])('rejects for good if the database is gone after %s, leaving no new one', async (_, closeConnections) => {
      closeConnections()
      await deleteDatabase(NAME)

      const index = new IndexStore(store)
      const results = await Promise.allSettled([
        index.getIndex(),
        index.hasIndex(),
        index.saveIndex(createIndex('item-1', 'deleted-1')),
        new LogCursorStore(store).load(),
        new LogCursorStore(store).save({ cursor: 1, lastPullAt: 1 }),
      ])
      for (const result of results) {
        // An AbortError would look like a cancelled poll
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { name: 'Error', message: expect.stringMatching(/delet/) },
        })
      }
      await expect(index.saveIndex(createIndex('item-1', 'deleted-1'))).rejects.toThrow(/delet/)
      await expect(index.getIndex()).rejects.toThrow(/delet/)
      expect(await listDatabaseNames()).not.toContain(NAME)
    })
  })

  it('reports an index that the browser cannot read as a failure, not as missing', async () => {
    const index = new IndexStore(openSession())
    await index.saveIndex(createIndex('item-1', 'deleted-1'))
    vi.spyOn(FakeIDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore) {
      return failingRequest(this, new DOMException('Storage fault', 'UnknownError'))
    })

    await expect(index.getIndex()).rejects.toMatchObject({ name: 'UnknownError' })
    await expect(index.hasIndex()).rejects.toMatchObject({ name: 'UnknownError' })
  })

  describe('clearing from the page', () => {
    /** Clears, checking that the connection it opened was closed */
    async function clear(): Promise<void> {
      const connections = await collectConnections(() => clearSyncMetadataStorage(accountId))
      expect(connections).toHaveLength(1)
      expect(() => connections[0].transaction(STORE)).toThrow(expect.objectContaining({ name: 'InvalidStateError' }))
    }

    it('works without a database', async () => {
      await clear()
      expect(await openSession().count()).toBe(0)
    })

    it('does nothing without an account', async () => {
      await clearSyncMetadataStorage('')
      expect(await listDatabaseNames()).toEqual([])
    })

    it('clears a closed session\'s data, and what a later one saved after a deletion', async () => {
      const session = openSession()
      await session.write({ put: { key: 'value' } })
      await session.close()
      await clear()
      expect(await openSession().count()).toBe(0)

      await Promise.all(created.splice(0).map(store => store.close()))
      await deleteDatabase(NAME)
      await clear()
      const later = openSession()
      await later.write({ put: { key: 'later' } })
      await clear()
      expect(await later.count()).toBe(0)
    })

    it('clears while a worker that never closed is still connected', async () => {
      const [connection] = await collectConnections(() => openSession().write({ put: { key: 'value' } }))
      // As when the worker hangs, so it would never yield to a deletion
      connection.onversionchange = null

      await clear()

      expect(await openOldBuild().length()).toBe(0)
      connection.close()
    })

    it('closes its connection when it fails', async () => {
      vi.spyOn(FakeIDBObjectStore.prototype, 'clear').mockImplementationOnce(() => {
        throw new DOMException('Storage fault', 'UnknownError')
      })
      const [connection] = await collectConnections(async () => {
        await expect(clearSyncMetadataStorage(accountId)).rejects.toThrow('Storage fault')
      })
      expect(() => connection.transaction(STORE)).toThrow(expect.objectContaining({ name: 'InvalidStateError' }))
    })
  })
})
