import { createRequire } from 'node:module'
import { IDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb'
import { deleteDatabase } from '../utils/deleteDatabase'
import { closeUnexpectedly, collectConnections, listDatabaseNames } from '../worker/__test__/closedDatabase'
import { mockLocalForage } from '../worker/__test__/testUtils'
import { clearAccountStore, createAccountStore, getAccountDatabaseName } from './createAccountStore'

const nodeRequire = createRequire(import.meta.url)

/** A new copy of localforage, as in a new worker. It keeps the `indexedDB` it finds when it loads. */
function loadLocalForage(): LocalForage {
  const path = nodeRequire.resolve('localforage')
  delete nodeRequire.cache[path]
  const loaded = nodeRequire(path) as LocalForage
  delete nodeRequire.cache[path]
  return loaded
}

describe.each(['sync-metadata', 'manual-recovery-items'])('the %s store with real localforage', storeName => {
  const accountId = 'account-1'
  const name = getAccountDatabaseName(storeName, accountId)
  let store: LocalForage
  let connections: IDBDatabase[]

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange)
    const localforage = loadLocalForage()
    mockLocalForage(config => localforage.createInstance(config))
    connections = await collectConnections(async () => {
      store = createAccountStore(storeName, accountId)
      await store.setItem('key', 'value')
    })
  })

  it('creates a new database at first use', async () => {
    expect(store.driver()).toBe(store.INDEXEDDB)
    expect(await store.getItem('key')).toBe('value')
    expect(await listDatabaseNames()).toContain(name)
  })

  it('reopens a database that is still there', async () => {
    closeUnexpectedly(connections)

    expect(await store.getItem('key')).toBe('value')
    await store.setItem('other', 1)
    expect(await store.keys()).toEqual(['key', 'other'])
  })

  it.each([
    ['closing unexpectedly', () => closeUnexpectedly(connections)],
    // The deletion's versionchange event closes the connection instead
    ['yielding to the deletion', () => {}],
  ])('rejects for good if the database is gone after %s, leaving no new one', async (_, closeConnections) => {
    closeConnections()
    await deleteDatabase(name)

    const results = await Promise.allSettled([store.setItem('key', 'new'), store.getItem('key'), store.length()])
    for (const result of results) {
      // An AbortError would look like a cancelled poll
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { name: 'Error', message: expect.stringContaining('deleted') },
      })
    }
    await expect(store.setItem('key', 'new')).rejects.toThrow('deleted')
    await expect(store.getItem('key')).rejects.toThrow('deleted')
    expect(await listDatabaseNames()).not.toContain(name)
  })

  it('still clears data a later session saved after the database was deleted', async () => {
    // The page clears stores itself, and outlives the sync workers
    const page = loadLocalForage()
    mockLocalForage(config => page.createInstance(config))
    await clearAccountStore(storeName, accountId)
    await deleteDatabase(name)
    await clearAccountStore(storeName, accountId)

    const worker = loadLocalForage().createInstance({ name, storeName })
    await worker.setItem('key', 'later')
    await clearAccountStore(storeName, accountId)
    expect(await worker.getItem('key')).toBeNull()
  })
})
