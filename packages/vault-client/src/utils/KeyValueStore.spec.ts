import { IDBFactory } from 'fake-indexeddb'
import { collectConnections, listDatabaseNames, watchCommits } from '../worker/__test__/closedDatabase'
import { KeyValueStore } from './KeyValueStore'

const NAME = 'test-db'

describe('KeyValueStore', () => {
  const created: KeyValueStore[] = []
  let store: KeyValueStore

  function create(): KeyValueStore {
    const result = new KeyValueStore(NAME, 'values', 'test database')
    created.push(result)
    return result
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    store = create()
  })

  afterEach(async () => {
    await Promise.all(created.splice(0).map(each => each.close()))
  })

  it('opens its database at the first request', async () => {
    expect(await listDatabaseNames()).toEqual([])
    const connections = await collectConnections(() => Promise.all([store.count(), store.get('a')]))
    expect(connections).toHaveLength(1)
    expect(await listDatabaseNames()).toEqual([NAME])
  })

  it('reads, counts, deletes and clears what it stored', async () => {
    await store.put(['a', { n: 1 }], ['b', 2])
    await store.put(['c', 3])

    expect(await store.get('a')).toEqual({ n: 1 })
    expect(await store.get('missing')).toBeUndefined()
    expect(await store.getAll()).toEqual([{ n: 1 }, 2, 3])
    expect(await store.count()).toBe(3)

    await store.delete('b')
    expect(await store.getAll()).toEqual([{ n: 1 }, 3])
    await store.clear()
    expect(await store.count()).toBe(0)
  })

  it('stores several values in one transaction, or none of them', async () => {
    await store.put(['a', 'old'])
    const commits = watchCommits()
    await store.put(['a', 1], ['b', 2])
    expect(commits.count).toBe(1)

    // A function can't be stored
    await expect(store.put(['a', 'new'], ['b', () => {}])).rejects.toThrow()
    expect(await store.getAll()).toEqual([1, 2])
  })

  describe('update', () => {
    it('puts, deletes or leaves the value it read, and resolves with the result', async () => {
      const put = await store.update('a', (current, writer) => {
        writer.put('new')
        return current
      })
      expect(put).toBeUndefined()
      expect(await store.update('a', current => current)).toBe('new')
      expect(await store.get('a')).toBe('new')

      await store.update('a', (_, writer) => writer.delete())
      expect(await store.count()).toBe(0)
    })

    it('loses no update made at the same time over another connection', async () => {
      const other = create()
      const increment = (target: KeyValueStore) => target.update('n', (current, writer) => {
        writer.put((current as number | undefined ?? 0) + 1)
      })
      await Promise.all(Array.from({ length: 10 }, (_, i) => increment(i % 2 ? store : other)))
      expect(await store.get('n')).toBe(10)
    })
  })

  it('finishes the requests in progress before closing, then rejects', async () => {
    const writing = store.put(['a', 1])
    await store.close()
    await writing
    await expect(store.get('a')).rejects.toThrow('The test database is closed')
    expect(await create().get('a')).toBe(1)
  })
})
