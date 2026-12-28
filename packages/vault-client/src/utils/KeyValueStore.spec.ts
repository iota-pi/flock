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

  it('reads, counts and deletes what it stored', async () => {
    await store.write({ put: { b: 2, a: { n: 1 } } })
    await store.write({ put: { c: 3 } })

    expect(await store.get('a')).toEqual({ n: 1 })
    expect(await store.get('missing')).toBeUndefined()
    expect(await store.getMany(['c', 'missing', 'a'])).toEqual([3, undefined, { n: 1 }])
    expect(await store.entries()).toEqual([['a', { n: 1 }], ['b', 2], ['c', 3]])
    expect(await store.count()).toBe(3)

    await store.write({ delete: ['b', 'missing'] })
    expect(await store.entries()).toEqual([['a', { n: 1 }], ['c', 3]])
  })

  it('writes and reads several keys in one transaction', async () => {
    await store.write({ put: { a: 'old', b: 'old' } })
    const commits = watchCommits()

    await store.write({ put: { a: 1, c: 2 }, delete: ['b'] })
    expect(commits.count).toBe(1)
    expect(await store.getMany(['a', 'b', 'c'])).toEqual([1, undefined, 2])
    expect(commits.count).toBe(2)
  })

  it('changes nothing if any of a write\'s changes fails', async () => {
    await store.write({ put: { a: 'old', b: 'old' } })

    // A function can't be stored
    await expect(store.write({ put: { a: 'new', c: () => {} }, delete: ['b'] })).rejects.toThrow()
    expect(await store.entries()).toEqual([['a', 'old'], ['b', 'old']])
  })

  it('stores a key that a write also deletes', async () => {
    await store.write({ put: { a: 'old' } })
    await store.write({ put: { a: 'new' }, delete: ['a'] })
    expect(await store.get('a')).toBe('new')
  })

  it('clears over a connection it then closes', async () => {
    await store.write({ put: { a: 1 } })
    const clearing = create()
    await clearing.clearAndClose()
    expect(await store.count()).toBe(0)
    await expect(clearing.count()).rejects.toThrow('The test database is closed')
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
    const writing = store.write({ put: { a: 1 } })
    await store.close()
    await writing
    await expect(store.get('a')).rejects.toThrow('The test database is closed')
    expect(await create().get('a')).toBe(1)
  })
})
