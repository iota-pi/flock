import * as Automerge from '@automerge/automerge/slim'
import {
  docIdOf,
  largeDoc,
  largeDocBinary,
  openEngineDocs,
  openRepoDocs,
  randomText,
  TestDisk,
  type DocStorage,
  type OpenDocStorage,
} from './__test__/docStorageHarness'
import { LocalDocs, NoStoredChangesError, type LocalDocHandle, type LocalDocsOptions } from './LocalDocs'
import type { RepoDoc } from './docStore/AutomergeDocStore'

const id = docIdOf('item-1')

// `docStorage.integration.spec.ts` covers what the engine needs from it
describe('LocalDocs', () => {
  let disk: TestDisk

  beforeEach(async () => {
    disk = await TestDisk.create()
  })

  function edit(handle: Pick<LocalDocHandle, 'change'>, n: number, length = 600): void {
    handle.change(draft => { draft[`edit-${n}`] = randomText(length, n + 100) })
  }

  const editsIn = (doc: object | null) => Object.keys(doc ?? {}).filter(key => key.startsWith('edit-')).sort()

  describe('on the same disk as automerge-repo', () => {
    async function session<T>(
      open: OpenDocStorage,
      task: (docs: DocStorage, adapter: ReturnType<TestDisk['openAdapter']>) => Promise<T>,
    ): Promise<T> {
      const adapter = disk.openAdapter()
      const docs = open(adapter)
      try {
        return await task(docs, adapter)
      } finally {
        await docs.close()
      }
    }

    /** Stores a doc if there is none, then `count` edits one at a time, numbered from `from` */
    async function write(open: OpenDocStorage, from: number, count: number): Promise<void> {
      await session(open, async docs => {
        const isNew = (await disk.keys(id)).length === 0
        const handle = isNew ? docs.import(largeDocBinary(), id) : await docs.find(id)
        await docs.flush([id])
        for (let n = from; n < from + count; n += 1) {
          edit(handle, n)
          await docs.flush([id])
        }
      })
    }

    async function read(open: OpenDocStorage): Promise<{ edits: string[]; heads: string[] }> {
      return session(open, async docs => {
        const doc = (await docs.find(id)).doc() as Automerge.Doc<RepoDoc>
        return { edits: editsIn(doc), heads: Automerge.getHeads(doc) }
      })
    }

    const kinds = async () => (await disk.keys(id)).map(key => key.split('/')[1])

    describe.each([
      { from: 'automerge-repo', to: 'LocalDocs', openFirst: openRepoDocs, openSecond: openEngineDocs },
      { from: 'LocalDocs', to: 'automerge-repo', openFirst: openEngineDocs, openSecond: openRepoDocs },
    ])('written by $from and opened by $to', ({ openFirst, openSecond }) => {
      it('has the same doc, from a snapshot alone or with incremental chunks', async () => {
        await write(openFirst, 0, 0)
        expect(await kinds()).toEqual(['snapshot'])
        expect(await read(openSecond)).toEqual(await read(openFirst))

        await write(openFirst, 0, 3)
        expect(await kinds()).toEqual(['incremental', 'incremental', 'incremental', 'snapshot'])
        const second = await read(openSecond)
        expect(second.edits).toHaveLength(3)
        expect(second).toEqual(await read(openFirst))
      })

      it('keeps every edit as each takes over from the other, through compactions', async () => {
        const seen = new Set<number>()
        for (let round = 0; round < 6; round += 1) {
          await write(round % 2 === 0 ? openFirst : openSecond, round * 5, 5)
          seen.add((await kinds()).length)
          expect((await read(openSecond)).edits).toHaveLength((round + 1) * 5)
          expect((await read(openFirst)).edits).toHaveLength((round + 1) * 5)
        }
        // Some rounds ended with fewer chunks than others, since they compacted
        expect(seen.size).toBeGreaterThan(1)
        expect((await kinds()).filter(kind => kind === 'snapshot')).toHaveLength(1)
      })

      it('opens and clears what an interrupted compaction left', async () => {
        await write(openFirst, 0, 3)
        // Stops a compaction as soon as its snapshot is stored
        let made = 3
        await session(openFirst, async (docs, adapter) => {
          const handle = await docs.find(id)
          vi.spyOn(adapter, 'remove').mockRejectedValue(new Error('The device crashed'))
          while ((await kinds()).filter(kind => kind === 'snapshot').length < 2) {
            edit(handle, made)
            made += 1
            await docs.flush([id]).catch(() => {})
          }
        })

        expect((await read(openSecond)).edits).toHaveLength(made)
        await write(openSecond, made, 12)
        expect((await kinds()).filter(kind => kind === 'snapshot')).toHaveLength(1)
        expect((await read(openSecond)).edits).toHaveLength(made + 12)
        expect((await read(openFirst)).edits).toHaveLength(made + 12)
      })
    })

    it('stores the same doc under the same chunk keys', async () => {
      // One history, applied by each to a disk of its own, so that nothing but the storage differs
      const versions: Uint8Array[] = [largeDocBinary()]
      let doc = Automerge.load<RepoDoc>(versions[0])
      for (let n = 0; n < 12; n += 1) {
        doc = Automerge.change(doc, draft => { draft[`edit-${n}`] = randomText(600, n) })
        versions.push(Automerge.save(doc))
      }

      async function keysAfterEach(open: OpenDocStorage): Promise<string[][]> {
        disk = await TestDisk.create()
        return session(open, async docs => {
          const keys: string[][] = []
          for (const version of versions) {
            docs.import(version, id)
            await docs.flush([id])
            keys.push(await disk.keys(id))
          }
          return keys
        })
      }

      const keys = await keysAfterEach(openEngineDocs)
      expect(keys).toEqual(await keysAfterEach(openRepoDocs))
      expect(keys.map(({ length }) => length)).toEqual(expect.arrayContaining([1, 2, 3]))
    })
  })

  describe('handles', () => {
    const adapters: ReturnType<TestDisk['openAdapter']>[] = []

    function start(options: LocalDocsOptions = {}, onOpenFailure?: () => void) {
      const adapter = disk.openAdapter(undefined, onOpenFailure)
      adapters.push(adapter)
      return { adapter, docs: new LocalDocs(adapter, options) }
    }

    afterEach(async () => {
      await Promise.all(adapters.splice(0).map(adapter => adapter.close()))
    })

    async function store(count: number): Promise<void> {
      const { docs } = start()
      const handle = docs.import(id, largeDoc())
      await docs.flush()
      for (let n = 0; n < count; n += 1) {
        edit(handle, n)
        await docs.flush()
      }
      await docs.shutdown()
    }

    /** Keeps the doc from loading until `release` is called */
    function holdLoad(adapter: ReturnType<TestDisk['openAdapter']>) {
      const loadRange = adapter.loadRange.bind(adapter)
      const reading = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      vi.spyOn(adapter, 'loadRange').mockImplementationOnce(async (...args) => {
        reading.resolve()
        await held.promise
        return loadRange(...args)
      })
      return { reading: reading.promise, release: held.resolve }
    }

    it('reports a doc that is added or changed, but not one that loads or an update that changes nothing', async () => {
      await store(1)
      const onChange = vi.fn()
      const { docs } = start({ onChange })
      const handle = await docs.find(id)
      expect(onChange).not.toHaveBeenCalled()
      edit(handle, 1)
      expect(onChange).toHaveBeenCalledExactlyOnceWith(id, handle.doc())
      docs.import(id, Automerge.clone(handle.doc()))
      handle.update(doc => doc)
      expect(onChange).toHaveBeenCalledTimes(1)
      const added = docs.import(docIdOf('item-2'), largeDoc())
      expect(onChange).toHaveBeenCalledTimes(2)
      expect(onChange).toHaveBeenLastCalledWith(added.documentId, added.doc())
    })

    it('stores a new doc at the next flush, even when the listener throws', async () => {
      const { docs } = start({ onChange: () => { throw new Error('The listener failed') } })
      const doc = largeDoc()
      expect(() => docs.import(id, doc)).toThrow('The listener failed')
      await docs.flush([id])
      expect(await disk.readDoc(id)).toEqual(doc)
    })

    it('stores a burst of edits, each flushed as it is made, in a few writes', async () => {
      const { docs, adapter } = start()
      const handle = docs.import(id, largeDoc())
      const save = vi.spyOn(adapter, 'save')
      const flushes = Array.from({ length: 50 }, async (_, n) => {
        edit(handle, n, 10)
        await docs.flush([id])
      })
      await Promise.all(flushes)
      expect(editsIn(await disk.readDoc(id))).toHaveLength(50)
      expect(save.mock.calls.length).toBeLessThanOrEqual(3)
    })

    it('refuses edits through the handle of a deleted doc, which nothing would store', async () => {
      const { docs } = start()
      const handle = docs.import(id, largeDoc())
      await docs.delete(id)
      expect(() => edit(handle, 1)).toThrow('has been deleted')
    })

    it('does not bring back a doc that is deleted while it loads', async () => {
      await store(1)
      const { docs, adapter } = start()
      const { reading, release } = holdLoad(adapter)
      const found = docs.find(id)
      await reading
      const deleted = docs.delete(id)
      release()
      await expect(found).rejects.toThrow('deleted while it was loading')
      await deleted
      expect(docs.get(id)).toBeUndefined()
      expect(await disk.keys(id)).toEqual([])
    })

    it('loads a doc that is deleted during a save only once it has gone', async () => {
      await store(1)
      const { docs, adapter } = start()
      edit(await docs.find(id), 1)
      const save = adapter.save.bind(adapter)
      const held = Promise.withResolvers<void>()
      const saving = Promise.withResolvers<void>()
      vi.spyOn(adapter, 'save').mockImplementationOnce(async (key, data) => {
        saving.resolve()
        await held.promise
        await save(key, data)
      })
      const flushed = docs.flush()
      await saving.promise
      const deleted = docs.delete(id)
      const loadRange = vi.spyOn(adapter, 'loadRange')
      const found = docs.find(id)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(loadRange).not.toHaveBeenCalled()
      held.resolve()
      await flushed
      await deleted
      await expect(found).rejects.toThrow(NoStoredChangesError)
      expect(await disk.keys(id)).toEqual([])
    })

    it('merges what is stored into a doc imported while it loads', async () => {
      await store(2)
      const { docs, adapter } = start()
      const { reading, release } = holdLoad(adapter)
      const found = docs.find(id)
      await reading
      const imported = docs.import(id, Automerge.change(largeDoc(), draft => { draft['edit-imported'] = true }))
      release()
      expect(await found).toBe(imported)
      expect(editsIn(imported.doc())).toEqual(['edit-0', 'edit-1', 'edit-imported'])
      await docs.flush()
      expect(editsIn(await disk.readDoc(id))).toEqual(['edit-0', 'edit-1', 'edit-imported'])
    })

    it('loses nothing when another connection compacts the doc while this one reads it', async () => {
      await store(3)
      const { docs, adapter } = start()
      const other = start()
      const loadRange = adapter.loadRange.bind(adapter)
      const spy = vi.spyOn(adapter, 'loadRange').mockImplementationOnce(async (...args) => {
        const chunks = await loadRange(...args)
        // As a tab that thaws would, once this read is done
        const handle = await other.docs.find(id)
        for (let n = 3; (await disk.keys(id)).length > 1; n += 1) {
          edit(handle, n)
          await other.docs.flush()
        }
        return chunks
      })

      const handle = await docs.find(id)

      expect(spy).toHaveBeenCalled()
      expect(editsIn(handle.doc())).toEqual(expect.arrayContaining(['edit-0', 'edit-1', 'edit-2']))

      // Nor does compacting from what it read
      for (let n = 100; n < 120; n += 1) {
        edit(handle, n)
        await docs.flush()
      }
      const stored = editsIn(await disk.readDoc(id))
      expect(stored).toEqual(expect.arrayContaining([...editsIn(handle.doc()), ...editsIn((await other.docs.find(id)).doc())]))
    })

    it('leaves a sync state that automerge-repo kept alone, even one it can\'t open', async () => {
      await store(2)
      const onOpenFailure = vi.fn()
      const syncState = [id, 'sync-state', 'peer']
      await disk.writeUnreadable(syncState)
      const { docs, adapter } = start({}, onOpenFailure)

      const handle = await docs.find(id)

      expect(onOpenFailure).not.toHaveBeenCalled()
      expect(editsIn(handle.doc())).toEqual(['edit-0', 'edit-1'])
      const remove = vi.spyOn(adapter, 'remove')
      for (let n = 2; remove.mock.calls.length === 0; n += 1) {
        edit(handle, n)
        await docs.flush()
      }
      expect(remove).not.toHaveBeenCalledWith(syncState)
      expect(await disk.has(syncState)).toBe(true)
    })

    it('stops waiting when its caller does, and carries on loading', async () => {
      await store(1)
      const { docs, adapter } = start()
      const { reading, release } = holdLoad(adapter)
      const controller = new AbortController()
      const found = docs.find(id, { signal: controller.signal })
      await reading
      controller.abort()
      await expect(found).rejects.toThrow('aborted')
      release()
      expect(editsIn((await docs.find(id)).doc())).toEqual(['edit-0'])
      expect(adapter.loadRange).toHaveBeenCalledTimes(1)
    })

    it('does not open a doc with only changes that wait for others', async () => {
      const base = largeDoc()
      const next = Automerge.change(base, draft => { draft['edit-1'] = true })
      await disk.write([id, 'incremental', 'waiting'], Automerge.saveSince(next, Automerge.getHeads(base)))
      const { docs } = start()
      await expect(docs.find(id)).rejects.toThrow(NoStoredChangesError)
      expect(await disk.keys(id)).toHaveLength(1)
    })

    it('stores nothing for a new doc until it has a change', async () => {
      const { docs } = start()
      const handle = docs.import(id, Automerge.init())
      await docs.flush()
      expect(await disk.keys(id)).toEqual([])
      edit(handle, 1)
      await docs.flush()
      expect(editsIn(await disk.readDoc(id))).toEqual(['edit-1'])
    })

    it('refuses edits and new docs from the moment it shuts down, which nothing would store', async () => {
      const { docs } = start()
      const handle = docs.import(id, largeDoc())
      edit(handle, 1)
      const shutdown = docs.shutdown()
      expect(() => edit(handle, 2)).toThrow('the docs have shut down')
      expect(() => docs.import(docIdOf('item-2'), largeDoc())).toThrow('the docs have shut down')
      await shutdown
      expect(editsIn(handle.doc())).toEqual(['edit-1'])
      expect(editsIn(await disk.readDoc(id))).toEqual(['edit-1'])
      expect(docs.get(docIdOf('item-2'))).toBeUndefined()
    })

    it('counts a doc as stored when only an old chunk of it can not be removed', async () => {
      await store(1)
      const { docs, adapter } = start()
      const handle = await docs.find(id)
      const remove = vi.spyOn(adapter, 'remove').mockRejectedValue(new Error('The disk failed'))
      let n = 1
      while (remove.mock.calls.length === 0) {
        edit(handle, n)
        n += 1
        await docs.flush([id])
      }
      expect(editsIn(await disk.readDoc(id))).toHaveLength(n)
      remove.mockRestore()

      // The next compaction clears what this one left
      do {
        edit(handle, n)
        n += 1
        await docs.flush([id])
      } while ((await disk.keys(id)).length > 1)
      expect(editsIn(await disk.readDoc(id))).toHaveLength(n)
    })
  })
})
