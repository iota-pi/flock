import * as Automerge from '@automerge/automerge/slim'
import type { ItemId } from '@vault/shared'
import { AbortError } from '../../utils/abort'
import { MemoryDocStorage } from '../__test__/MemoryDocStorage'
import { createTestDocStore } from '../__test__/testUtils'
import { LocalDocs } from '../LocalDocs'
import { toDocumentIdFromItemId } from '../utils/automerge'
import type { AutomergeDocStore, RepoDoc } from './AutomergeDocStore'

describe('AutomergeDocStore', () => {
  const itemId = 'item-1' as ItemId
  let storage: MemoryDocStorage
  let docStore: AutomergeDocStore

  beforeEach(() => {
    storage = new MemoryDocStorage()
    docStore = createTestDocStore(storage)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    docStore.shutdown()
  })

  const base = () => Automerge.from<RepoDoc>({ title: 'base' })
  const withEdit = (doc: Automerge.Doc<RepoDoc>, field: string) => (
    Automerge.change(Automerge.clone(doc), draft => { draft[field] = true })
  )
  /** Changes with no dependencies: more than one means the item's ID has a second history */
  const rootChanges = (doc: unknown) => Automerge.getAllChanges(doc as Automerge.Doc<RepoDoc>)
    .filter(change => Automerge.decodeChange(change).deps.length === 0).length

  /** Stores the doc and then opens the storage afresh, so that the doc has yet to load */
  async function store(doc: Automerge.Doc<RepoDoc>): Promise<void> {
    await docStore.hydrateAutomergeDocumentBinary(itemId, Automerge.save(doc))
    await restart()
  }

  async function restart(): Promise<void> {
    await docStore.flushToStorage([itemId])
    docStore = createTestDocStore(storage)
  }

  /** Stores a change without the change it depends on, so there's data but no doc to load */
  async function storeWaitingChange(doc: Automerge.Doc<RepoDoc>): Promise<void> {
    const change = Automerge.saveSince(withEdit(doc, 'waiting'), Automerge.getHeads(doc))
    await storage.save([toDocumentIdFromItemId(itemId), 'incremental', 'waiting'], change)
  }

  const failReads = () => vi.spyOn(storage, 'loadRange').mockRejectedValue(new Error('The disk failed'))

  describe('hydrateAutomergeDocumentBinary', () => {
    const hydrate = (doc: Automerge.Doc<RepoDoc>, options?: { knownToExist?: boolean }) => (
      docStore.hydrateAutomergeDocumentBinary(itemId, Automerge.save(doc), options)
    )

    it('ignores a binary that is empty or not bytes', async () => {
      for (const binary of [null, new Uint8Array(0)]) {
        expect(await docStore.hydrateAutomergeDocumentBinary(itemId, binary as Uint8Array))
          .toEqual({ hasLocalChanges: false, incomingHeads: [] })
      }
    })

    it('adds a doc the device lacks', async () => {
      const doc = base()
      expect(await hydrate(doc)).toEqual({ hasLocalChanges: false, incomingHeads: Automerge.getHeads(doc) })
      await restart()
      expect(await docStore.readItemSnapshot(itemId)).toEqual({ title: 'base' })
    })

    it.each(['loaded', 'only stored'])('merges into a doc that is %s, keeping local edits', async state => {
      const start = base()
      await store(withEdit(start, 'local'))
      if (state === 'loaded') await docStore.findHandle(itemId)
      const remote = withEdit(start, 'remote')

      expect(await hydrate(remote)).toEqual({ hasLocalChanges: true, incomingHeads: Automerge.getHeads(remote) })

      await restart()
      expect(await docStore.readItemSnapshot(itemId)).toEqual({ title: 'base', local: true, remote: true })
    })

    it('reports no local changes when the snapshot has all of them', async () => {
      const start = base()
      await store(start)
      const remote = withEdit(start, 'remote')
      expect(await hydrate(remote)).toEqual({ hasLocalChanges: false, incomingHeads: Automerge.getHeads(remote) })
      expect(await docStore.readItemSnapshot(itemId)).toMatchObject({ remote: true })
    })

    it('says when the merged doc is deleted', async () => {
      const start = base()
      await store(withEdit(start, 'deleted'))
      expect((await hydrate(withEdit(start, 'remote'))).isDeleted).toBe(true)
    })

    it('adds an indexed doc that has gone from storage, and reports that it had', async () => {
      const onLocalDataMissing = vi.fn()
      docStore = createTestDocStore(storage, { onLocalDataMissing })
      expect((await hydrate(base(), { knownToExist: true })).hasLocalChanges).toBe(false)
      expect(onLocalDataMissing).toHaveBeenCalledExactlyOnceWith(itemId)
      expect(await docStore.readItemSnapshot(itemId)).toEqual({ title: 'base' })
    })

    it.each([{}, { knownToExist: true }])('throws and changes nothing when the doc can not be read, with %o', async options => {
      const start = base()
      await store(withEdit(start, 'local'))
      const stored = storage.keys()
      const reads = failReads()

      await expect(hydrate(withEdit(start, 'remote'), options)).rejects.toThrow('The disk failed')

      await docStore.flushToStorage([itemId])
      expect(storage.keys()).toEqual(stored)
      reads.mockRestore()
      expect(await docStore.readItemSnapshot(itemId)).toEqual({ title: 'base', local: true })
    })

    it('completes a doc whose stored changes were waiting for what it brings', async () => {
      const start = base()
      await storeWaitingChange(start)
      await hydrate(start)
      await restart()
      expect(await docStore.readItemSnapshot(itemId)).toEqual({ title: 'base', waiting: true })
    })

    it('adds nothing for a snapshot with no changes', async () => {
      expect(await hydrate(Automerge.init())).toEqual({ hasLocalChanges: false, incomingHeads: [] })
      expect(await docStore.findHandle(itemId)).toBeUndefined()
    })
  })

  describe('findHandle', () => {
    it('finds a loaded doc without reading storage', async () => {
      await store(base())
      const handle = await docStore.findHandle(itemId)
      const reads = [vi.spyOn(storage, 'loadRange'), vi.spyOn(storage, 'has')]
      expect(handle?.doc()).toEqual({ title: 'base' })
      expect(await docStore.findHandle(itemId)).toBe(handle)
      for (const read of reads) expect(read).not.toHaveBeenCalled()
    })

    it('finds nothing for an item with no doc, or one that can not be read', async () => {
      expect(await docStore.findHandle(itemId)).toBeUndefined()
      await store(base())
      const reads = failReads()
      expect(await docStore.findHandle(itemId)).toBeUndefined()
      reads.mockRestore()
      expect((await docStore.findHandle(itemId))?.doc()).toEqual({ title: 'base' })
    })

    it('reports an indexed item as missing only once storage confirms it', async () => {
      const onLocalDataMissing = vi.fn()
      docStore = createTestDocStore(storage, { onLocalDataMissing })
      await docStore.findHandle(itemId)
      const reads = failReads()
      await docStore.findHandle(itemId, { knownToExist: true })
      reads.mockRestore()
      vi.spyOn(storage, 'has').mockRejectedValueOnce(new Error('The disk failed'))
      await docStore.findHandle(itemId, { knownToExist: true })
      await storeWaitingChange(base())
      await docStore.findHandle(itemId, { knownToExist: true })
      expect(onLocalDataMissing).not.toHaveBeenCalled()

      await storage.removeRange([toDocumentIdFromItemId(itemId)])
      await docStore.findHandle(itemId, { knownToExist: true })
      expect(onLocalDataMissing).toHaveBeenCalledExactlyOnceWith(itemId)
    })
  })

  describe('hasDataInStorage', () => {
    it('says whether anything is stored for the item, and throws if it can not tell', async () => {
      expect(await docStore.hasDataInStorage(itemId)).toBe(false)
      await store(base())
      expect(await docStore.hasDataInStorage(itemId)).toBe(true)
      vi.spyOn(storage, 'has').mockRejectedValue(new Error('The disk failed'))
      await expect(docStore.hasDataInStorage(itemId)).rejects.toThrow('The disk failed')
    })

    it('refuses to check storage after shutdown', async () => {
      const has = vi.spyOn(storage, 'has')
      docStore.shutdown()
      await expect(docStore.hasDataInStorage(itemId)).rejects.toThrow(AbortError)
      expect(has).not.toHaveBeenCalled()
    })
  })

  describe('changeDocument', () => {
    const create = (field: string, options: { knownToExist?: boolean } = {}) => (
      docStore.changeDocument(itemId, draft => { draft[field] = true }, { createIfMissing: true, ...options })
    )

    it('creates a doc, which is stored with its first change', async () => {
      expect(await create('first')).toBe(true)
      await restart()
      expect(await docStore.readItemSnapshot(itemId)).toEqual({ first: true })
    })

    it('edits a stored doc rather than creating one over it', async () => {
      await store(base())
      expect(await create('second')).toBe(true)
      const doc = await docStore.readItemSnapshot(itemId)
      expect(doc).toEqual({ title: 'base', second: true })
      expect(rootChanges(doc)).toBe(1)
    })

    it('creates one doc for concurrent first edits', async () => {
      expect(await Promise.all([create('a'), create('b')])).toEqual([true, true])
      const doc = await docStore.readItemSnapshot(itemId)
      expect(doc).toEqual({ a: true, b: true })
      expect(rootChanges(doc)).toBe(1)
    })

    it('makes a later lookup wait for a doc that is being created', async () => {
      const created = create('first')
      const found = docStore.findHandle(itemId)
      expect(await created).toBe(true)
      expect((await found)?.doc()).toEqual({ first: true })
    })

    describe('refuses to create a doc', () => {
      async function tryToCreate(options?: { knownToExist?: boolean }) {
        const stored = storage.keys()
        const isChanged = await create('edit', options)
        await docStore.flushToStorage([itemId])
        const hasStored = storage.keys().join() !== stored.join()
        return { isChanged, hasStored, doc: docStore.readLoadedDoc(itemId) }
      }
      const refused = { isChanged: false, hasStored: false, doc: undefined }

      it('when the stored one can not be read', async () => {
        await store(base())
        failReads()
        expect(await tryToCreate()).toEqual(refused)
      })

      it('when stored changes are waiting for others', async () => {
        await storeWaitingChange(base())
        expect(await tryToCreate()).toEqual(refused)
      })

      it('when the item is known to exist', async () => {
        expect(await tryToCreate({ knownToExist: true })).toEqual(refused)
      })

      it('when storage can not say whether the item has data', async () => {
        vi.spyOn(storage, 'has').mockRejectedValue(new Error('The disk failed'))
        expect(await tryToCreate()).toEqual(refused)
      })
    })

    it('creates nothing when the change makes no changes, or throws', async () => {
      const change = (change: () => void) => docStore.changeDocument(itemId, change, { createIfMissing: true })
      expect(await change(() => {})).toBe(true)
      expect(await change(() => { throw new Error('Change failed') })).toBe(false)
      expect(await docStore.findHandle(itemId)).toBeUndefined()
    })

    it('returns false for a missing doc when not asked to create it', async () => {
      expect(await docStore.changeDocument(itemId, () => {})).toBe(false)
    })

    it('returns false and leaves the doc alone when the change throws', async () => {
      await store(base())
      expect(await docStore.changeDocument(itemId, draft => {
        draft.title = 'half done'
        throw new Error('Change failed')
      })).toBe(false)
      expect(await docStore.readItemSnapshot(itemId)).toEqual({ title: 'base' })
    })
  })

  describe('withItemLock', () => {
    it('serializes concurrent withItemLock operations on the same itemId (mutual exclusion)', async () => {
      const itemId = 'mutex-item-1' as ItemId
      const log: string[] = []
      let resolveFirst: () => void

      const op1 = docStore.withItemLock(itemId, async () => {
        log.push('op1:start')
        await new Promise<void>(res => { resolveFirst = res })
        log.push('op1:finish')
        return 'res1'
      })

      const op2 = docStore.withItemLock(itemId, async () => {
        log.push('op2:start')
        log.push('op2:finish')
        return 'res2'
      })

      // Yield microtasks so op1 enters its lock and executes up to the promise
      await new Promise(res => setTimeout(res, 0))

      // op2 must be waiting behind op1
      expect(log).toEqual(['op1:start'])

      resolveFirst!()
      const [r1, r2] = await Promise.all([op1, op2])

      expect(r1).toBe('res1')
      expect(r2).toBe('res2')
      expect(log).toEqual(['op1:start', 'op1:finish', 'op2:start', 'op2:finish'])
    })

    it('allows concurrent execution across different itemIds without head-of-line blocking (deadlock freedom)', async () => {
      const itemA = 'item-A' as ItemId
      const itemB = 'item-B' as ItemId
      const log: string[] = []
      let resolveA: () => void
      let resolveB: () => void

      const opA = docStore.withItemLock(itemA, async () => {
        log.push('A:start')
        await new Promise<void>(res => { resolveA = res })
        log.push('A:finish')
      })

      const opB = docStore.withItemLock(itemB, async () => {
        log.push('B:start')
        await new Promise<void>(res => { resolveB = res })
        log.push('B:finish')
      })

      // Yield microtasks so both locks begin their tasks
      await new Promise(res => setTimeout(res, 0))

      // Both should start concurrently because they have different item IDs
      expect(log).toContain('A:start')
      expect(log).toContain('B:start')

      resolveA!()
      resolveB!()
      await Promise.all([opA, opB])

      expect(log).toContain('A:finish')
      expect(log).toContain('B:finish')
    })

    it('releases lock when an operation throws an error (no deadlock on failure)', async () => {
      const itemId = 'error-lock-item' as ItemId

      await expect(
        docStore.withItemLock(itemId, async () => {
          throw new Error('Lock internal error')
        })
      ).rejects.toThrow('Lock internal error')

      // Subsequent operation on the same item ID must succeed without stalling
      const nextResult = await docStore.withItemLock(itemId, async () => 'recovered')
      expect(nextResult).toBe('recovered')
    })

    it('makes lookups wait', async () => {
      const held = Promise.withResolvers<void>()
      const op = docStore.withItemLock(itemId, () => held.promise)
      const onFound = vi.fn()
      const found = docStore.findHandle(itemId).then(onFound)
      await new Promise(resolve => setTimeout(resolve, 5))
      expect(onFound).not.toHaveBeenCalled()
      held.resolve()
      await Promise.all([op, found])
      expect(onFound).toHaveBeenCalled()
    })
  })

  it('flushes docs that are loaded and skips others', async () => {
    const save = vi.spyOn(storage, 'save')
    await docStore.hydrateAutomergeDocumentBinary(itemId, Automerge.save(base()))
    await docStore.flushToStorage([itemId, 'not-loaded' as ItemId])
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('reads no item for a missing doc', async () => {
    expect(await docStore.getAutomergeItem(itemId)).toBeNull()
  })

  it('leaves the docs running when it shuts down, since their storage closes them', async () => {
    const docs = new LocalDocs(storage)
    const shutdown = vi.spyOn(docs, 'shutdown')
    createTestDocStore(storage, { docs }).shutdown()
    expect(shutdown).not.toHaveBeenCalled()
  })

  describe('log changes', () => {
    function concatenate(changes: Uint8Array[]): Uint8Array {
      const row = new Uint8Array(changes.reduce((total, change) => total + change.byteLength, 0))
      let offset = 0
      for (const change of changes) {
        row.set(change, offset)
        offset += change.byteLength
      }
      return row
    }

    async function seed(id: ItemId, doc: Automerge.Doc<RepoDoc>) {
      await docStore.hydrateAutomergeDocumentBinary(id, Automerge.save(doc))
      return (await docStore.findHandle(id))!
    }

    it('applies concatenated changes to a loaded doc, reporting the heads either side', async () => {
      const itemId = 'log-item-1' as ItemId
      const start = base()
      await seed(itemId, start)
      const edited = Automerge.change(Automerge.change(Automerge.clone(start), d => { d.a = 1 }), d => { d.b = 2 })
      const onApplied = vi.fn()

      const result = await docStore.applyIncomingChanges(
        itemId,
        concatenate(Automerge.getChangesSince(edited, Automerge.getHeads(start))),
        onApplied,
      )

      expect(result).toEqual({ status: 'applied', addedChanges: true })
      expect(onApplied).toHaveBeenCalledWith({ headsBefore: Automerge.getHeads(start), headsAfter: Automerge.getHeads(edited) })
      expect(await docStore.readItemSnapshot(itemId)).toMatchObject({ a: 1, b: 2 })
    })

    it('changes nothing when a row is applied twice', async () => {
      const itemId = 'log-item-2' as ItemId
      const start = base()
      await seed(itemId, start)
      const edited = Automerge.change(Automerge.clone(start), d => { d.a = 1 })
      const row = concatenate(Automerge.getChangesSince(edited, Automerge.getHeads(start)))

      await docStore.applyIncomingChanges(itemId, row)
      const result = await docStore.applyIncomingChanges(itemId, row)

      expect(result).toEqual({ status: 'applied', addedChanges: false })
    })

    it('merges into concurrent local edits', async () => {
      const itemId = 'log-item-3' as ItemId
      const start = base()
      const handle = await seed(itemId, start)
      handle.change(d => { d.local = true })
      const edited = Automerge.change(Automerge.clone(start), d => { d.remote = true })

      await docStore.applyIncomingChanges(itemId, concatenate(Automerge.getChangesSince(edited, Automerge.getHeads(start))))

      expect(await docStore.readItemSnapshot(itemId)).toMatchObject({ local: true, remote: true })
    })

    it('creates an unknown doc from a row that holds its whole history', async () => {
      const itemId = 'log-item-4' as ItemId
      const onApplied = vi.fn()

      const result = await docStore.applyIncomingChanges(itemId, concatenate(Automerge.getChangesSince(base(), [])), onApplied)

      expect(result).toEqual({ status: 'applied', addedChanges: true })
      expect(onApplied).toHaveBeenCalledWith({ headsBefore: [], headsAfter: expect.any(Array) })
      expect(await docStore.readItemSnapshot(itemId)).toMatchObject({ title: 'base' })
    })

    it('stores nothing for an unknown doc whose dependencies are missing', async () => {
      const itemId = 'log-item-5' as ItemId
      const start = base()
      const edited = Automerge.change(Automerge.clone(start), d => { d.a = 1 })

      const result = await docStore.applyIncomingChanges(
        itemId,
        concatenate(Automerge.getChangesSince(edited, Automerge.getHeads(start))),
      )

      expect(result).toEqual({ status: 'missingDeps' })
      expect(await docStore.findHandle(itemId)).toBeUndefined()
      expect(storage.keys()).toEqual([])
    })

    it('reports missing dependencies on a loaded doc, and applies them when the parents arrive', async () => {
      const itemId = 'log-item-6' as ItemId
      const start = base()
      await seed(itemId, start)
      const parent = Automerge.change(Automerge.clone(start), d => { d.a = 1 })
      const child = Automerge.change(Automerge.clone(parent), d => { d.b = 2 })
      const orphan = concatenate(Automerge.getChangesSince(child, Automerge.getHeads(parent)))

      expect(await docStore.applyIncomingChanges(itemId, orphan)).toEqual({ status: 'missingDeps' })
      expect((await docStore.getMissingDeps(itemId)).length).toBe(1)

      await docStore.hydrateAutomergeDocumentBinary(itemId, Automerge.save(parent))

      expect(await docStore.getMissingDeps(itemId)).toEqual([])
      expect(await docStore.readItemSnapshot(itemId)).toMatchObject({ a: 1, b: 2 })
    })

    it('reads what a doc has after the server heads', async () => {
      const itemId = 'log-item-7' as ItemId
      const start = base()
      const handle = await seed(itemId, start)
      handle.change(d => { d.a = 1 })

      const read = await docStore.readChangesSince(itemId, Automerge.getHeads(start))

      expect(read?.changes).toHaveLength(1)
      expect(read?.heads).toEqual(Automerge.getHeads(handle.doc()))
      expect(read?.isDeleted).toBe(false)
      expect((await docStore.readChangesSince(itemId, read!.heads))?.changes).toEqual([])
      handle.change(d => { d.deleted = true })
      expect((await docStore.readChangesSince(itemId, read!.heads))?.isDeleted).toBe(true)
    })

    it('reads the whole history for heads the doc lacks', async () => {
      const itemId = 'log-item-8' as ItemId
      await seed(itemId, base())

      const read = await docStore.readChangesSince(itemId, ['a'.repeat(64)])

      expect(read?.changes).toHaveLength(1)
    })

    it('reads nothing from a doc it can not load', async () => {
      expect(await docStore.readChangesSince('log-item-9' as ItemId, [])).toBeNull()
    })
  })
})
