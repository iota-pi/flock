import * as Automerge from '@automerge/automerge/slim'
import type { DocumentId } from '@automerge/automerge-repo/slim'
import type { RepoDoc } from './docStore/AutomergeDocStore'
import {
  crashAtWrite,
  docIdOf,
  interceptWrites,
  largeDocBinary,
  NEVER_SAVE_MS,
  openEngineDocs,
  openRepoDocs,
  randomText,
  TestDisk,
  type DocStorage,
  type Handle,
  type OpenDocStorage,
} from './__test__/docStorageHarness'
import type { VaultIndexedDBStorageAdapter } from './VaultIndexedDBStorageAdapter'

const id = docIdOf('item-1')

/**
 * What the engine needs from whatever stores its docs. automerge-repo 2.6.0-alpha.3 fails the cases marked
 * `fails: isRepo`.
 */
const engines: { name: string; open: OpenDocStorage; isRepo: boolean }[] = [
  { name: 'the engine\'s docs', open: openEngineDocs, isRepo: false },
  { name: 'automerge-repo, which older builds use', open: openRepoDocs, isRepo: true },
]

describe.each(engines)('doc storage: $name', ({ open, isRepo }) => {
  let disk: TestDisk
  const sessions: DocStorage[] = []

  beforeEach(async () => {
    disk = await TestDisk.create()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(sessions.splice(0).map(session => session.close()))
  })

  function start(saveDelayMs = NEVER_SAVE_MS): { docs: DocStorage; adapter: VaultIndexedDBStorageAdapter } {
    const adapter = disk.openAdapter()
    const docs = open(adapter, saveDelayMs)
    sessions.push(docs)
    return { docs, adapter }
  }

  async function restart(docs: DocStorage): Promise<DocStorage> {
    await docs.close()
    return start().docs
  }

  /** Makes edits that each leave a field of their own, so any that is lost can be named */
  function edit(handle: Handle, n: number, length = 600): void {
    handle.change(draft => { draft[`edit-${n}`] = randomText(length, n + 100) })
  }

  function editsIn(doc: Automerge.Doc<RepoDoc> | null | undefined): string[] {
    return Object.keys(doc ?? {}).filter(key => key.startsWith('edit-')).sort()
  }

  const edits = (...ns: number[]) => ns.map(n => `edit-${n}`)
  const docOf = (handle: Handle) => handle.doc() as Automerge.Doc<RepoDoc>
  const headsOf = (handle: Handle) => Automerge.getHeads(docOf(handle))

  const kindsOnDisk = async () => (await disk.keys(id)).map(key => key.split('/')[1])

  /** A stored snapshot with one incremental chunk per edit in `ns` */
  async function storeWithIncrementals(ns: number[]): Promise<void> {
    const { docs } = start()
    const handle = docs.import(largeDocBinary(), id)
    await docs.flush([id])
    for (const n of ns) {
      edit(handle, n)
      await docs.flush([id])
    }
    await docs.close()
    expect(await kindsOnDisk()).toEqual([...ns.map(() => 'incremental'), 'snapshot'])
  }

  describe('loading', () => {
    it('rejects for a doc it has no data for', async () => {
      await expect(start().docs.find(id)).rejects.toThrow()
    })

    it('loads a doc from its snapshot and incremental chunks', async () => {
      await storeWithIncrementals([1, 2, 3])
      const handle = await start().docs.find(id)
      expect(editsIn(handle.doc())).toEqual(edits(1, 2, 3))
    })

    it('gives concurrent finds one doc, read once', async () => {
      await storeWithIncrementals([1])
      const { docs, adapter } = start()
      const loadRange = vi.spyOn(adapter, 'loadRange')
      const [first, second] = await Promise.all([docs.find(id), docs.find(id)])
      edit(first, 2)
      expect(editsIn(second.doc())).toEqual(edits(1, 2))
      const reads = loadRange.mock.calls.map(([key]) => key.join('/'))
      expect(reads.length).toBe(new Set(reads).size)
    })

    it('shows a doc only once it has loaded', { fails: isRepo }, async () => {
      await storeWithIncrementals([1])
      const { docs, adapter } = start()
      const loadRange = adapter.loadRange.bind(adapter)
      const held = Promise.withResolvers<void>()
      vi.spyOn(adapter, 'loadRange').mockImplementation(async key => {
        await held.promise
        return loadRange(key)
      })
      const found = docs.find(id)
      const early = docs.peek(id)
      held.resolve()
      const handle = await found
      expect(docs.peek(id)?.doc()).toEqual(handle.doc())
      expect(early).toBeUndefined()
    })

    it('rejects when a read fails, and leaves what is stored alone', async () => {
      await storeWithIncrementals([1])
      const before = await disk.keys(id)
      const { docs, adapter } = start()
      vi.spyOn(adapter, 'loadRange').mockRejectedValueOnce(new Error('The disk failed'))
      await expect(docs.find(id)).rejects.toThrow()
      await docs.close()
      expect(await disk.keys(id)).toEqual(before)
    })

    it('finds a doc again after a failed read', { fails: isRepo }, async () => {
      await storeWithIncrementals([1])
      const { docs, adapter } = start()
      vi.spyOn(adapter, 'loadRange').mockRejectedValueOnce(new Error('The disk failed'))
      await expect(docs.find(id)).rejects.toThrow()
      expect(editsIn((await docs.find(id)).doc())).toEqual(edits(1))
    })

    it('fails the whole load when one chunk can not be opened', async () => {
      await storeWithIncrementals([1, 2])
      await disk.writeUnreadable([id, 'incremental', 'damaged'])
      const { docs } = start()
      await expect(docs.find(id)).rejects.toThrow()
      await docs.close()

      await disk.remove([id, 'incremental', 'damaged'])
      expect(editsIn((await start().docs.find(id)).doc())).toEqual(edits(1, 2))
    })
  })

  describe('saving', () => {
    it('stores an edit soon after it is made', async () => {
      const { docs } = start(10)
      const handle = docs.import(largeDocBinary(), id)
      edit(handle, 1)
      await vi.waitFor(async () => expect(editsIn(await disk.readDoc(id))).toEqual(edits(1)))
      edit(handle, 2)
      await vi.waitFor(async () => expect(editsIn(await disk.readDoc(id))).toEqual(edits(1, 2)))
    })

    it('stores a burst of edits in a few writes, ending with the last', async () => {
      const { docs, adapter } = start(20)
      const handle = docs.import(largeDocBinary(), id)
      const save = vi.spyOn(adapter, 'save')
      for (let n = 0; n < 50; n += 1) edit(handle, n, 10)
      await vi.waitFor(async () => expect(editsIn(await disk.readDoc(id))).toHaveLength(50))
      expect(save.mock.calls.filter(([key]) => key[0] === id).length).toBeLessThanOrEqual(3)
    })

    it('has stored every edit once a flush resolves', async () => {
      const { docs } = start()
      const handle = docs.import(largeDocBinary(), id)
      edit(handle, 1)
      await docs.flush([id])
      expect(Automerge.getHeads((await disk.readDoc(id))!)).toEqual(headsOf(handle))
    })

    it('flushes only the docs it is given, or every one', async () => {
      const other = docIdOf('item-2')
      const { docs } = start()
      docs.import(largeDocBinary(), id)
      docs.import(largeDocBinary(), other)
      await docs.flush([id])
      expect(await disk.readDoc(id)).not.toBeNull()
      expect(await disk.readDoc(other)).toBeNull()
      await docs.flush()
      expect(await disk.readDoc(other)).not.toBeNull()
    })

    it('writes nothing for a doc that has not changed', async () => {
      await storeWithIncrementals([1])
      const { docs, adapter } = start()
      await docs.find(id)
      const save = vi.spyOn(adapter, 'save')
      await docs.flush([id])
      expect(save.mock.calls.filter(([key]) => key[0] === id)).toEqual([])
    })

    it('stores edits made while a save is running', async () => {
      const { docs, adapter } = start(10)
      const handle = docs.import(largeDocBinary(), id)
      await docs.flush([id])
      const started = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      interceptWrites(adapter, async (_method, _key, write) => {
        started.resolve()
        await held.promise
        await write()
      })
      edit(handle, 1)
      const flushed = docs.flush([id])
      await started.promise
      edit(handle, 2)
      const flushedAgain = docs.flush([id])
      edit(handle, 3)
      held.resolve()
      await flushed
      await flushedAgain
      expect(editsIn(await disk.readDoc(id))).toEqual(expect.arrayContaining(edits(1, 2)))
      await vi.waitFor(async () => expect(editsIn(await disk.readDoc(id))).toEqual(edits(1, 2, 3)))
    })

    it('rejects a flush that fails, and stores the edits at the next', async () => {
      await storeWithIncrementals([1])
      const { docs, adapter } = start()
      const handle = await docs.find(id)
      edit(handle, 2)
      const save = vi.spyOn(adapter, 'save').mockRejectedValue(new DOMException('The disk is full', 'QuotaExceededError'))
      await expect(docs.flush([id])).rejects.toThrow()
      save.mockRestore()
      await docs.flush([id])
      expect(editsIn(await disk.readDoc(id))).toEqual(edits(1, 2))
    })

    it('carries on after a throttled save fails, and stores its edits with the next', async () => {
      const { docs, adapter } = start(10)
      const handle = docs.import(largeDocBinary(), id)
      await docs.flush([id])
      const save = vi.spyOn(adapter, 'save').mockRejectedValue(new DOMException('The disk is full', 'QuotaExceededError'))
      edit(handle, 1)
      await vi.waitFor(() => expect(save).toHaveBeenCalled())
      save.mockRestore()
      edit(handle, 2)
      await vi.waitFor(async () => expect(editsIn(await disk.readDoc(id))).toEqual(edits(1, 2)))
    })
  })

  describe('compacting', () => {
    /** Edits and flushes until the chunks on disk are down to one snapshot again */
    async function editUntilCompacted(docs: DocStorage, handle: Handle, from: number): Promise<number[]> {
      const made: number[] = []
      do {
        const n = from + made.length
        edit(handle, n)
        made.push(n)
        await docs.flush([id])
        expect(made.length).toBeLessThan(50)
      } while ((await kindsOnDisk()).length > 1)
      return made
    }

    it('replaces the chunks with one snapshot once the edits outgrow it', async () => {
      await storeWithIncrementals([1, 2])
      let { docs } = start()
      const handle = await docs.find(id)
      const made = await editUntilCompacted(docs, handle, 3)
      expect(await kindsOnDisk()).toEqual(['snapshot'])
      docs = await restart(docs)
      expect(editsIn((await docs.find(id)).doc())).toEqual(edits(1, 2, ...made).sort())
    })

    it('never removes a chunk it has not loaded', async () => {
      await storeWithIncrementals([1])
      const { docs } = start()
      const handle = await docs.find(id)
      // As an old tab that was frozen would, when it thaws after another has taken over
      const other = Automerge.change(
        Automerge.clone(docOf(handle)),
        draft => { draft['edit-from-elsewhere'] = true },
      )
      await disk.write([id, 'incremental', 'elsewhere'], Automerge.saveSince(other, headsOf(handle)))
      const heads = headsOf(handle)

      for (let n = 2; n < 30; n += 1) {
        edit(handle, n)
        await docs.flush([id])
      }

      expect(await disk.keys(id)).toContain(`${id}/incremental/elsewhere`)
      const found = await (await restart(docs)).find(id)
      expect(docOf(found)['edit-from-elsewhere']).toBe(true)
      expect(Automerge.hasHeads(docOf(found), heads)).toBe(true)
      expect(editsIn(found.doc())).toHaveLength(30)
    })

    it('keeps changes that are still waiting for others when it removes their chunk', async () => {
      await storeWithIncrementals([1])
      const base = (await disk.readDoc(id))!
      const missing = Automerge.change(base, draft => { draft['edit-missing'] = true })
      const waiting = Automerge.change(missing, draft => { draft['edit-waiting'] = true })
      await disk.write([id, 'incremental', 'waiting'], Automerge.saveSince(waiting, Automerge.getHeads(missing)))

      let { docs } = start()
      const handle = await docs.find(id)
      expect(editsIn(handle.doc())).toEqual(edits(1))
      await editUntilCompacted(docs, handle, 2)

      docs = await restart(docs)
      const reopened = await docs.find(id)
      const late = docs.import(Automerge.save(missing), id)
      expect(editsIn(late.doc())).toEqual(expect.arrayContaining(['edit-missing', 'edit-waiting']))
      expect(late.doc()).toEqual(reopened.doc())
    })
  })

  describe('crashing', () => {
    /** The first edit made once the device is back */
    const nextEdit = 40

    /**
     * Stores edits one at a time until the write numbered `at` crashes the device, then checks what a
     * new session has. Returns whether there was such a write.
     */
    async function crashDuringSaves(
      at: number,
      reachesDisk: boolean,
      saves: number[],
      stored: number[],
    ): Promise<boolean> {
      disk = await TestDisk.create()
      await storeWithIncrementals(stored)
      const { docs, adapter } = start()
      const handle = await docs.find(id)
      const crash = crashAtWrite(adapter, at, { reachesDisk })
      const flushed = [...stored]
      let heads = headsOf(handle)
      for (const n of saves) {
        edit(handle, n)
        try {
          await docs.flush([id])
        } catch {
          // The crash. What the save had written is checked below.
        }
        if (crash.hasCrashed()) break
        flushed.push(n)
        heads = headsOf(handle)
      }
      await docs.close()
      vi.restoreAllMocks()

      let after = start().docs
      let found = await after.find(id)
      expect(editsIn(found.doc())).toEqual(expect.arrayContaining(edits(...flushed)))
      expect(Automerge.hasHeads(docOf(found), heads)).toBe(true)
      const survivors = editsIn(found.doc())

      // Whatever the crash left behind, later saves and compactions lose nothing either
      for (let n = nextEdit; n < nextEdit + 15; n += 1) {
        edit(found, n)
        await after.flush([id])
      }
      after = await restart(after)
      found = await after.find(id)
      expect(editsIn(found.doc())).toEqual(expect.arrayContaining(survivors))
      expect(editsIn(found.doc())).toHaveLength(survivors.length + 15)
      await after.close()
      return crash.hasCrashed()
    }

    describe.each([
      { name: 'before a write reaches the disk', reachesDisk: false },
      { name: 'after a write reaches the disk', reachesDisk: true },
    ])('$name', ({ reachesDisk }) => {
      it('loses no stored edit, whichever write of a save or compaction it is', async () => {
        let writes = 0
        // Until a run gets through every save, so there is no write left to crash at
        while (await crashDuringSaves(writes, reachesDisk, [4, 5, 6, 7, 8, 9, 10], [1, 2, 3])) writes += 1
        // One per save, and a compaction's removals of a snapshot and at least three other chunks
        expect(writes).toBeGreaterThanOrEqual(7 + 4)
      })

      it('keeps a new doc whole or not at all', async () => {
        const { docs, adapter } = start()
        const handle = docs.import(largeDocBinary(), id)
        edit(handle, 1)
        interceptWrites(adapter, async (_method, key, write) => {
          if (key[0] !== id || reachesDisk) await write()
          if (key[0] === id) throw new DOMException('The device crashed', 'AbortError')
        })
        await expect(docs.flush([id])).rejects.toThrow()
        await docs.close()
        vi.restoreAllMocks()

        const found = await start().docs.find(id).then(docOf, () => null)
        expect(found === null).toBe(!reachesDisk)
        expect(editsIn(found)).toEqual(reachesDisk ? edits(1) : [])
      })
    })

    it('compacts away what an interrupted compaction left', async () => {
      await storeWithIncrementals([1, 2, 3])
      const { docs: crashed, adapter } = start()
      let handle = await crashed.find(id)
      interceptWrites(adapter, async (method, _key, write) => {
        if (method !== 'save') throw new DOMException('The device crashed', 'AbortError')
        await write()
      })
      const isCompacted = async () => (await kindsOnDisk()).filter(kind => kind === 'snapshot').length > 1
      let made = 3
      while (!await isCompacted()) {
        made += 1
        edit(handle, made)
        await crashed.flush([id]).catch(() => {})
        expect(made).toBeLessThan(30)
      }
      vi.restoreAllMocks()

      const docs = await restart(crashed)
      handle = await docs.find(id)
      const all = Array.from({ length: made }, (_, i) => i + 1)
      expect(editsIn(handle.doc())).toEqual(edits(...all).sort())
      do {
        made += 1
        edit(handle, made)
        await docs.flush([id])
        expect(made).toBeLessThan(60)
      } while ((await kindsOnDisk()).length > 1)
      expect(await kindsOnDisk()).toEqual(['snapshot'])
      expect(editsIn((await (await restart(docs)).find(id)).doc())).toHaveLength(made)
    })
  })

  describe('importing and deleting', () => {
    it('merges an import into a doc that is loaded', async () => {
      await storeWithIncrementals([1])
      const { docs } = start()
      const handle = await docs.find(id)
      const elsewhere = Automerge.change(
        Automerge.clone(docOf(handle)),
        draft => { draft['edit-3'] = true },
      )
      edit(handle, 2)
      docs.import(Automerge.save(elsewhere), id)
      expect(editsIn(handle.doc())).toEqual(edits(1, 2, 3))
      await docs.flush([id])
      expect(editsIn(await disk.readDoc(id))).toEqual(edits(1, 2, 3))
    })

    it('removes every chunk of a deleted doc', async () => {
      await storeWithIncrementals([1, 2])
      const { docs } = start()
      const handle = await docs.find(id)
      edit(handle, 3)
      await docs.delete(id)
      await docs.close()
      expect(await disk.keys(id)).toEqual([])
      await expect(start().docs.find(id)).rejects.toThrow()
    })

    it('leaves nothing behind when a doc is deleted during a save', { fails: isRepo }, async () => {
      await storeWithIncrementals([1, 2])
      const { docs, adapter } = start()
      const handle = await docs.find(id)
      const started = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      interceptWrites(adapter, async (method, _key, write) => {
        if (method === 'save') {
          started.resolve()
          await held.promise
        }
        await write()
      })
      edit(handle, 3)
      const flushed = docs.flush([id])
      await started.promise
      const deleted = docs.delete(id)
      setTimeout(held.resolve, 20)
      await Promise.allSettled([flushed, deleted])
      await docs.close()
      expect(await disk.keys(id)).toEqual([])
    })

    /** Deletes a stored doc and imports `binary` under its ID, then returns what a new session finds */
    async function reimport(binary: Uint8Array): Promise<Handle> {
      const { docs } = start()
      await docs.find(id)
      await docs.delete(id)
      docs.import(binary, id)
      await docs.flush([id])
      return (await restart(docs)).find(id)
    }

    it('stores a deleted doc that is imported again with other changes', { fails: isRepo }, async () => {
      await storeWithIncrementals([1, 2])
      const other = Automerge.change((await disk.readDoc(id))!, draft => { draft['edit-3'] = true })
      expect(editsIn((await reimport(Automerge.save(other))).doc())).toEqual(edits(1, 2, 3))
    })

    it('stores a deleted doc that is imported again with the same changes', { fails: isRepo }, async () => {
      await storeWithIncrementals([1, 2])
      const same = Automerge.save((await disk.readDoc(id))!)
      expect(editsIn((await reimport(same)).doc())).toEqual(edits(1, 2))
    })
  })

  describe('shutting down', () => {
    it('stores what has not been saved yet', async () => {
      const { docs } = start()
      const handle = docs.import(largeDocBinary(), id)
      edit(handle, 1)
      await docs.close()
      expect(editsIn(await disk.readDoc(id))).toEqual(edits(1))
    })

    it('writes nothing afterwards', async () => {
      const { docs, adapter } = start(10)
      const handle = docs.import(largeDocBinary(), id)
      const written: DocumentId[] = []
      edit(handle, 1)
      await docs.close()
      interceptWrites(adapter, async (_method, key) => { written.push(key[0] as DocumentId) })
      try {
        edit(handle, 2)
      } catch {
        // Refusing the edit would be fine too
      }
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(written).toEqual([])
      expect(editsIn(await disk.readDoc(id))).toEqual(edits(1))
    })
  })
})
