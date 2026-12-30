import { createHash } from 'node:crypto'
import * as Automerge from '@automerge/automerge/slim'
import {
  docIdOf,
  largeDoc,
  openEngineDocs,
  randomText,
  TestDisk,
  type DocStorage,
} from './__test__/docStorageHarness'
import earlierBuildChunks from './__test__/earlierBuildChunks.json'
import { LocalDocs, NoStoredChangesError, type LocalDocHandle, type LocalDocsOptions } from './LocalDocs'
import type { StoredDoc } from './docStore/AutomergeDocStore'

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

  // `earlierBuildChunks.json` holds what builds before `LocalDocs` stored for the history below, recorded from
  // the library they used (automerge-repo 2.6.0-alpha.3): the keys after each version, and every chunk's bytes.
  // Never regenerate it from `LocalDocs`.
  describe('on the same disk as an earlier build', () => {
    const recorded: { steps: string[][]; chunks: Record<string, string> } = earlierBuildChunks

    /** The doc after each step. Its actor and times are fixed, so that its heads are always the same. */
    function createVersions(): Automerge.Doc<StoredDoc>[] {
      const empty = Automerge.init<StoredDoc>({ actor: 'aa' })
      const versions = [Automerge.change(empty, { time: 0 }, draft => { draft.body = randomText(1500, 1) })]
      for (let n = 0; n < recorded.steps.length - 1; n += 1) {
        const edited = Automerge.clone(versions[n], { actor: 'aa' })
        versions.push(Automerge.change(edited, { time: 0 }, draft => { draft[`edit-${n}`] = randomText(400, n + 100) }))
      }
      return versions
    }

    const isSnapshot = (key: string) => key.startsWith('snapshot/')
    const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

    async function writeRecorded(keys: Iterable<string>): Promise<void> {
      for (const key of keys) {
        await disk.write([id, ...key.split('/')], new Uint8Array(Buffer.from(recorded.chunks[key], 'base64')))
      }
    }

    async function withDocs<T>(task: (docs: DocStorage) => Promise<T>): Promise<T> {
      const docs = openEngineDocs(disk.openAdapter())
      try {
        return await task(docs)
      } finally {
        await docs.close()
      }
    }

    it('opens what it stored, with and without incremental chunks', async () => {
      const versions = createVersions()
      for (const [step, keys] of recorded.steps.entries()) {
        disk = await TestDisk.create()
        await writeRecorded(keys)
        const doc = await withDocs(async docs => (await docs.find(id)).doc() as Automerge.Doc<StoredDoc>)
        expect(doc).toEqual(versions[step])
        expect(Automerge.getHeads(doc)).toEqual(Automerge.getHeads(versions[step]))
      }
    })

    it('stores the same chunks as it did, so that it can open them after a rollback', async () => {
      const versions = createVersions()
      await withDocs(async docs => {
        for (const [step, version] of versions.entries()) {
          docs.import(Automerge.save(version), id)
          await docs.flush([id])
          const keys = (await disk.keys(id)).map(key => key.slice(id.length + 1))
          const expected = recorded.steps[step]
          expect(keys.filter(isSnapshot)).toEqual(expected.filter(isSnapshot))
          expect(keys).toHaveLength(expected.length)
        }
      })
      // Incremental chunks are compared by how they're keyed, since an Automerge update may compress them differently
      const recordedChunks = Object.entries(recorded.chunks)
        .map(([key, data]) => ({ key: key.split('/'), data: Buffer.from(data, 'base64') }))
      const stored = (await disk.chunks(id)).map(({ key, data }) => ({ key: key.slice(1), data: data! }))
      for (const chunks of [recordedChunks, stored]) {
        const incremental = chunks.filter(({ key }) => key[0] === 'incremental')
        expect(incremental.length).toBeGreaterThan(0)
        for (const { key, data } of incremental) expect(key).toEqual(['incremental', sha256(data)])
      }
    })

    it('opens and clears what its interrupted compaction left', async () => {
      const compacted = recorded.steps.findIndex((keys, step) => step > 0 && keys.length === 1)
      // Its new snapshot was stored, but none of the old chunks removed
      const keys = new Set([...recorded.steps[compacted - 1], ...recorded.steps[compacted]])
      expect(Array.from(keys).filter(isSnapshot)).toHaveLength(2)
      await writeRecorded(keys)

      await withDocs(async docs => {
        const handle = await docs.find(id)
        expect(editsIn(handle.doc())).toHaveLength(compacted)
        let made = compacted
        do {
          edit(handle, made)
          made += 1
          await docs.flush([id])
          expect(made).toBeLessThan(50)
        } while ((await disk.keys(id)).length > 1)
        expect(editsIn(await disk.readDoc(id))).toHaveLength(made)
      })
    })
  })

  describe('handles', () => {
    const adapters: ReturnType<TestDisk['openAdapter']>[] = []

    function start(options: LocalDocsOptions = { onChange: vi.fn() }, onOpenFailure?: () => void) {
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

    it('leaves a sync state that an earlier build kept alone, even one it can\'t open', async () => {
      await store(2)
      const onOpenFailure = vi.fn()
      const syncState = [id, 'sync-state', 'peer']
      await disk.writeUnreadable(syncState)
      const { docs, adapter } = start(undefined, onOpenFailure)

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
