import { ItemOperations, type ItemOperationsDeps } from './ItemOperations'
import { RecoveryManager } from './RecoveryManager'
import type { VaultDoc } from '../shared/types'
import { passthroughCodec } from './domain'
import { settingsDocId, type ItemId } from '@vault/shared'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'
import { spyOnExports } from '../../test/moduleMocks'

/** Never opened, as its functions are mocked */
const recoveryStore = manualRecoveryStoreModule.createManualRecoveryStore('account-1')

const mockReadManualRecoveryEntries = vi.fn()
const mockReadManualRecoveryCount = vi.fn()
const mockRemoveManualRecoveryEntryByItemId = vi.fn()
const mockUpsertManualRecoveryEntry = vi.fn()

beforeEach(() => {
  spyOnExports(manualRecoveryStoreModule, {
    readManualRecoveryEntries: (...args: any[]) => mockReadManualRecoveryEntries(...args),
    readManualRecoveryCount: (...args: any[]) => mockReadManualRecoveryCount(...args),
    removeManualRecoveryEntryByItemId: (...args: any[]) => mockRemoveManualRecoveryEntryByItemId(...args),
    upsertManualRecoveryEntry: (...args: any[]) => mockUpsertManualRecoveryEntry(...args),
  })
})

describe('ItemOperations', () => {
  let deps: ItemOperationsDeps
  let operations: ItemOperations
  let emitMock: any
  let changeDocumentMock: any
  let addItemIdsMock: any
  let removeItemIdsMock: any
  let markDocumentDirtyMock: any
  let replaceServerSnapshotMock: any
  let getAutomergeItemMock: any
  let flushToStorageMock: any
  let hasDataInStorageMock: any
  let isLocallyUnreadableMock: any
  let forgetPendingChangesMock: any

  beforeEach(() => {
    vi.clearAllMocks()
    mockReadManualRecoveryEntries.mockResolvedValue([])
    mockReadManualRecoveryCount.mockResolvedValue(0)
    mockRemoveManualRecoveryEntryByItemId.mockResolvedValue(undefined)
    mockUpsertManualRecoveryEntry.mockResolvedValue({ entry: { id: 'mock-entry' }, changed: true })
    emitMock = vi.fn()
    changeDocumentMock = vi.fn()
    addItemIdsMock = vi.fn()
    removeItemIdsMock = vi.fn().mockResolvedValue(undefined)
    markDocumentDirtyMock = vi.fn().mockResolvedValue(undefined)
    replaceServerSnapshotMock = vi.fn().mockResolvedValue(undefined)
    getAutomergeItemMock = vi.fn()
    flushToStorageMock = vi.fn().mockResolvedValue(undefined)
    hasDataInStorageMock = vi.fn().mockResolvedValue(true)
    isLocallyUnreadableMock = vi.fn().mockReturnValue(false)
    forgetPendingChangesMock = vi.fn().mockResolvedValue(undefined)

    deps = {
      accountId: 'account-1',
      docStore: {
        changeDocument: changeDocumentMock,
        getAutomergeItem: getAutomergeItemMock,
        flushToStorage: flushToStorageMock,
        hasDataInStorage: hasDataInStorageMock,
        codec: { ...passthroughCodec, isCorrupt: (doc: VaultDoc) => doc.type === 'error' },
      } as any,
      indexManager: {
        addItemIds: addItemIdsMock,
        listItemIds: vi.fn().mockResolvedValue([]),
        removeItemIds: removeItemIdsMock,
      } as any,
      eventHub: {
        emit: emitMock,
      } as any,
      isLocallyUnreadable: isLocallyUnreadableMock,
      markDocumentDirty: markDocumentDirtyMock,
      forgetPendingChanges: forgetPendingChangesMock,
      replaceServerSnapshot: replaceServerSnapshotMock,
      isHeld: () => false,
      recoveryManager: new RecoveryManager({ store: recoveryStore, eventHub: { emit: emitMock } as any }),
    }

    operations = new ItemOperations(deps)
  })

  /** Makes changeDocument run its change against `docs[id]`, as the doc store would */
  function backChangesWithDocs(docs: Record<string, Record<string, unknown>>) {
    changeDocumentMock.mockImplementation(async (id: ItemId, change: (doc: any) => void) => {
      docs[id] ??= {}
      change(docs[id])
      return true
    })
    getAutomergeItemMock.mockImplementation(async (id: ItemId) => docs[id] ?? null)
  }

  describe('createItem', () => {
    const testItem = { id: 'item-1' as ItemId, type: 'note', text: 'hello' } as unknown as VaultDoc

    it('indexes and marks document dirty when changeDocument succeeds', async () => {
      changeDocumentMock.mockResolvedValue(true)

      await operations.createItem(testItem)

      expect(addItemIdsMock).toHaveBeenCalledWith(['item-1'])
      expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-1')
      expect(emitMock).not.toHaveBeenCalled()
    })

    it('stores the doc before the index lists it', async () => {
      changeDocumentMock.mockResolvedValue(true)

      await operations.createItem(testItem)

      expect(flushToStorageMock).toHaveBeenCalledWith(['item-1'])
      expect(flushToStorageMock.mock.invocationCallOrder[0])
        .toBeLessThan(addItemIdsMock.mock.invocationCallOrder[0])
    })

    it('leaves the item out of the index when its doc cannot be stored', async () => {
      changeDocumentMock.mockResolvedValue(true)
      flushToStorageMock.mockRejectedValue(new Error('disk full'))
      getAutomergeItemMock.mockResolvedValue(null)

      await operations.createItem(testItem)

      expect(addItemIdsMock).not.toHaveBeenCalled()
      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'mutationFailed' }))
    })

    it('emits mutationFailed and itemUpdated with null when changeDocument returns false', async () => {
      changeDocumentMock.mockResolvedValue(false)
      getAutomergeItemMock.mockResolvedValue(null)

      await operations.createItem(testItem)

      expect(addItemIdsMock).not.toHaveBeenCalled()
      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledWith({
        type: 'mutationFailed',
        mutationType: 'create',
        error: 'Failed to create document item-1',
      })
      expect(getAutomergeItemMock).toHaveBeenCalledWith('item-1')
      expect(emitMock).toHaveBeenCalledWith({
        type: 'itemUpdated',
        id: 'item-1',
        item: null,
      })
    })

    it('emits mutationFailed when changeDocument throws', async () => {
      changeDocumentMock.mockRejectedValue(new Error('Storage unavailable'))

      await operations.createItem(testItem)

      expect(emitMock).toHaveBeenCalledWith({
        type: 'mutationFailed',
        mutationType: 'create',
        error: 'Storage unavailable',
      })
    })
  })

  describe('mutateItem', () => {
    const itemId = 'item-1' as ItemId
    const changes = { text: 'updated text' }

    it('marks document dirty when changeDocument succeeds', async () => {
      changeDocumentMock.mockResolvedValue(true)

      await operations.mutateItem(itemId, changes)

      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
      expect(emitMock).not.toHaveBeenCalled()
    })

    it('marks the item, then stores its doc, before it returns', async () => {
      const calls: string[] = []
      changeDocumentMock.mockImplementation(async () => { calls.push('change'); return true })
      markDocumentDirtyMock.mockImplementation(async () => { calls.push('mark') })
      flushToStorageMock.mockImplementation(async () => { calls.push('store') })

      await operations.mutateItem(itemId, changes)

      expect(calls).toEqual(['change', 'mark', 'store'])
      expect(flushToStorageMock).toHaveBeenCalledExactlyOnceWith([itemId])
    })

    it('tells the user when the doc cannot be stored, and sends the state it still has', async () => {
      const docs = { [itemId]: { id: itemId, text: 'old' } }
      backChangesWithDocs(docs)
      flushToStorageMock.mockRejectedValue(new Error('disk error'))

      await operations.mutateItem(itemId, changes)

      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
      expect(emitMock.mock.calls.map(([event]: any[]) => event)).toEqual([
        { type: 'mutationFailed', mutationType: 'edit', error: 'disk error' },
        { type: 'itemUpdated', id: itemId, item: { id: itemId, text: 'updated text' } },
      ])
    })

    it('leaves a full disk to its own warning, as the edit and its mark wait for `retrySave`', async () => {
      changeDocumentMock.mockResolvedValue(true)
      flushToStorageMock.mockRejectedValue(new AggregateError([new DOMException('Full', 'QuotaExceededError')]))

      await operations.mutateItem(itemId, changes)

      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
      expect(emitMock).not.toHaveBeenCalled()
    })

    it('leaves the index alone when a full disk keeps a deleted doc from being stored', async () => {
      changeDocumentMock.mockResolvedValue(true)
      flushToStorageMock.mockRejectedValueOnce(new DOMException('Full', 'QuotaExceededError'))

      await operations.mutateItem(itemId, { deleted: true })

      expect(flushToStorageMock).toHaveBeenCalledExactlyOnceWith([itemId])
      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
      expect(removeItemIdsMock).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'mutationFailed' }))
    })

    it('stores a deleted doc before the index records its tombstone', async () => {
      changeDocumentMock.mockResolvedValue(true)

      await operations.mutateItem(itemId, { deleted: true })

      expect(flushToStorageMock).toHaveBeenCalledWith([itemId])
      expect(flushToStorageMock.mock.invocationCallOrder[0])
        .toBeLessThan(removeItemIdsMock.mock.invocationCallOrder[0])
      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
    })

    it('leaves the index alone, but still pushes the delete, when the deleted doc cannot be stored', async () => {
      changeDocumentMock.mockResolvedValue(true)
      flushToStorageMock.mockRejectedValue(new Error('disk full'))

      await operations.mutateItem(itemId, { deleted: true })

      expect(removeItemIdsMock).not.toHaveBeenCalled()
      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
      expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'mutationFailed' }))
    })

    it('applies scalar changes and reconciles array changes in changeDocument callback', async () => {
      let changeCallback: ((doc: any) => void) | undefined
      changeDocumentMock.mockImplementation(async (_id: any, cb: any) => {
        changeCallback = cb
        return true
      })

      const testDoc: any = {
        name: 'Old Name',
        notes: [{ id: 'n1', text: 'Old note', archived: false, time: 100 }],
        members: ['m1'],
      }

      await operations.mutateItem(itemId, {
        name: 'New Name',
        notes: [
          { id: 'n2', text: 'New note', archived: false, time: 200 },
          { id: 'n1', text: 'Edited note', archived: true, time: 100 },
        ],
        members: ['m1', 'm2'] as any,
      })

      expect(changeCallback).toBeDefined()
      changeCallback!(testDoc)

      expect(testDoc.name).toBe('New Name')
      expect(testDoc.notes.length).toBe(2)
      expect(testDoc.notes[0].id).toBe('n2')
      expect(testDoc.notes[1].id).toBe('n1')
      expect(testDoc.notes[1].text).toBe('Edited note')
      expect(testDoc.notes[1].archived).toBe(true)
      expect(testDoc.members).toEqual(['m1', 'm2'])
    })

    it('emits mutationFailed and itemUpdated when changeDocument returns false', async () => {
      changeDocumentMock.mockResolvedValue(false)
      const trueState = { id: itemId, text: 'old text' }
      getAutomergeItemMock.mockResolvedValue(trueState)

      await operations.mutateItem(itemId, changes)

      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledWith({
        type: 'mutationFailed',
        mutationType: 'edit',
        error: `Failed to update document ${itemId}`,
      })
      expect(getAutomergeItemMock).toHaveBeenCalledWith(itemId)
      expect(emitMock).toHaveBeenCalledWith({
        type: 'itemUpdated',
        id: itemId,
        item: trueState,
      })
    })

    it('emits mutationFailed and itemUpdated when changeDocument throws', async () => {
      changeDocumentMock.mockRejectedValue(new Error('Doc update error'))
      const trueState = { id: itemId, text: 'old text' }
      getAutomergeItemMock.mockResolvedValue(trueState)

      await operations.mutateItem(itemId, changes)

      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledWith({
        type: 'mutationFailed',
        mutationType: 'edit',
        error: 'Doc update error',
      })
      expect(getAutomergeItemMock).toHaveBeenCalledWith(itemId)
      expect(emitMock).toHaveBeenCalledWith({
        type: 'itemUpdated',
        id: itemId,
        item: trueState,
      })
    })
  })

  describe('mutating deleted items', () => {
    const itemId = 'item-1' as ItemId

    it('refuses an edit of a deleted doc and emits its true state as null', async () => {
      const docs = { [itemId]: { id: itemId, text: 'old', deleted: true } }
      backChangesWithDocs(docs)

      await operations.mutateItem(itemId, { text: 'stale edit', deleted: false } as Partial<VaultDoc>)

      expect(docs[itemId]).toEqual({ id: itemId, text: 'old', deleted: true })
      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      expect(addItemIdsMock).not.toHaveBeenCalled()
      expect(removeItemIdsMock).not.toHaveBeenCalled()
      expect(emitMock.mock.calls.map(([event]: any[]) => event)).toEqual([
        { type: 'mutationFailed', mutationType: 'edit', reason: 'deleted', error: `Cannot edit deleted item ${itemId}` },
        { type: 'itemUpdated', id: itemId, item: null },
      ])
    })

    it('refuses a whole-object edit with no deleted flag', async () => {
      const docs = { [itemId]: { id: itemId, text: 'old', deleted: true } }
      backChangesWithDocs(docs)

      await operations.mutateItem(itemId, { id: itemId, text: 'stale edit' } as Partial<VaultDoc>)

      expect(docs[itemId]).toEqual({ id: itemId, text: 'old', deleted: true })
      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledWith({ type: 'itemUpdated', id: itemId, item: null })
    })

    it.each([false, undefined])('ignores deleted: %s in a change, leaving any concurrent remote delete to win the merge', async deleted => {
      const docs: Record<string, Record<string, unknown>> = { [itemId]: { id: itemId, text: 'old' } }
      backChangesWithDocs(docs)

      await operations.mutateItem(itemId, { text: 'new', deleted } as Partial<VaultDoc>)

      expect(docs[itemId]).toEqual({ id: itemId, text: 'new' })
      expect('deleted' in docs[itemId]).toBe(false)
      expect(addItemIdsMock).not.toHaveBeenCalled()
      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
      expect(emitMock).not.toHaveBeenCalled()
    })

    it('still deletes a live doc', async () => {
      const docs: Record<string, Record<string, unknown>> = { [itemId]: { id: itemId, text: 'old' } }
      backChangesWithDocs(docs)

      await operations.mutateItem(itemId, { deleted: true } as Partial<VaultDoc>)

      expect(docs[itemId]).toEqual({ id: itemId, text: 'old', deleted: true })
      expect(removeItemIdsMock).toHaveBeenCalledWith([itemId])
      expect(markDocumentDirtyMock).toHaveBeenCalledWith(itemId)
    })
  })

  describe('saveItems', () => {
    const items = ['item-1', 'item-2', 'item-3'].map(id => ({ id, text: 'private' }) as unknown as VaultDoc)
    const failures = () => emitMock.mock.calls.map(([event]: any[]) => event)
      .filter((event: any) => event.type === 'mutationFailed')

    it('reports nothing when every item is stored', async () => {
      changeDocumentMock.mockResolvedValue(true)

      expect(await operations.saveItems(items)).toBe(true)
      expect(failures()).toEqual([])
    })

    it('reports several failed items once, without their content', async () => {
      changeDocumentMock.mockImplementation(async (id: ItemId) => id === 'item-1')

      expect(await operations.saveItems(items)).toBe(false)
      expect(failures()).toEqual([
        { type: 'mutationFailed', mutationType: 'store', error: 'Failed to store 2 of 3 items' },
      ])
    })

    it('reports docs that could not be written to storage', async () => {
      changeDocumentMock.mockResolvedValue(true)
      flushToStorageMock.mockRejectedValue(new Error('disk full'))

      expect(await operations.saveItems(items)).toBe(false)
      expect(failures()).toHaveLength(1)
    })

    it('leaves failures to store what sync received unreported', async () => {
      changeDocumentMock.mockResolvedValue(false)

      await operations.storeItems(items, { markDirty: false })

      expect(failures()).toEqual([])
    })
  })

  describe('storeItems', () => {
    it('stores the docs before the index records them', async () => {
      backChangesWithDocs({ 'item-del': { id: 'item-del' } })

      await operations.storeItems([
        { id: 'item-live' as ItemId, text: 'new' } as unknown as VaultDoc,
        { id: 'item-del' as ItemId, deleted: true } as unknown as VaultDoc,
      ])

      expect(flushToStorageMock).toHaveBeenCalledWith(['item-live', 'item-del'])
      const flushedAt = flushToStorageMock.mock.invocationCallOrder[0]
      expect(flushedAt).toBeLessThan(addItemIdsMock.mock.invocationCallOrder[0])
      expect(flushedAt).toBeLessThan(removeItemIdsMock.mock.invocationCallOrder[0])
    })

    it('leaves the index alone and emits the true state when the docs cannot be stored', async () => {
      backChangesWithDocs({ 'item-del': { id: 'item-del' } })
      flushToStorageMock.mockRejectedValue(new Error('disk full'))

      await operations.storeItems([
        { id: 'item-live' as ItemId, text: 'new' } as unknown as VaultDoc,
        { id: 'item-del' as ItemId, deleted: true } as unknown as VaultDoc,
      ])

      expect(addItemIdsMock).not.toHaveBeenCalled()
      expect(removeItemIdsMock).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'itemUpdated', id: 'item-live' }))
      expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'itemUpdated', id: 'item-del' }))
    })

    it('does not undelete an existing deleted doc', async () => {
      const docs: Record<string, Record<string, unknown>> = {
        'item-del': { id: 'item-del', text: 'old', deleted: true },
        'item-live': { id: 'item-live', text: 'old' },
      }
      backChangesWithDocs(docs)

      await operations.storeItems([
        { id: 'item-del' as ItemId, text: 'stale', deleted: false } as unknown as VaultDoc,
        { id: 'item-live' as ItemId, text: 'new', deleted: false } as unknown as VaultDoc,
      ])

      expect(docs['item-del']).toEqual({ id: 'item-del', text: 'old', deleted: true })
      expect(docs['item-live']).toEqual({ id: 'item-live', text: 'new' })
      expect(addItemIdsMock).toHaveBeenCalledWith(['item-live'])
      expect(markDocumentDirtyMock).toHaveBeenCalledTimes(1)
      expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-live')
      expect(emitMock).toHaveBeenCalledWith({ type: 'itemUpdated', id: 'item-del', item: null })
    })

    it('still applies a tombstone to an existing deleted doc', async () => {
      const docs: Record<string, Record<string, unknown>> = {
        'item-del': { id: 'item-del', deleted: true },
      }
      backChangesWithDocs(docs)

      await operations.storeItems([{ id: 'item-del' as ItemId, deleted: true } as VaultDoc], { markDirty: false })

      expect(docs['item-del']).toEqual({ id: 'item-del', deleted: true })
      expect(removeItemIdsMock).toHaveBeenCalledWith(['item-del'])
      expect(emitMock).not.toHaveBeenCalled()
    })

    it('creates a missing doc from a live object', async () => {
      const docs: Record<string, Record<string, unknown>> = {}
      backChangesWithDocs(docs)

      await operations.storeItems([{ id: 'item-new' as ItemId, text: 'imported' } as unknown as VaultDoc])

      expect(docs['item-new']).toEqual({ id: 'item-new', text: 'imported' })
      expect(addItemIdsMock).toHaveBeenCalledWith(['item-new'])
    })

    it('handles successful items and thrown exceptions gracefully', async () => {
      const items = [
        { id: 'item-1' as ItemId, text: 'one' } as unknown as VaultDoc,
        { id: 'item-2' as ItemId, text: 'two' } as unknown as VaultDoc,
      ]

      changeDocumentMock.mockImplementation(async (id: ItemId) => {
        if (id === 'item-1') return true
        throw new Error('Disk failure')
      })
      getAutomergeItemMock.mockResolvedValue({ id: 'item-2' as ItemId, text: 'fallback' })

      await operations.storeItems(items)

      expect(addItemIdsMock).toHaveBeenCalledWith(['item-1'])
      expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-1')
      expect(getAutomergeItemMock).toHaveBeenCalledWith('item-2')
      expect(emitMock).toHaveBeenCalledWith({
        type: 'itemUpdated',
        id: 'item-2',
        item: { id: 'item-2', text: 'fallback' },
      })
    })

    it('removes deleted items from index and marks them dirty by default without adding to index', async () => {
      const items = [
        { id: 'item-del-1' as ItemId, deleted: true } as unknown as VaultDoc,
      ]

      changeDocumentMock.mockResolvedValue(true)

      await operations.storeItems(items)

      expect(removeItemIdsMock).toHaveBeenCalledWith(['item-del-1'])
      expect(addItemIdsMock).not.toHaveBeenCalled()
      expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-del-1')
    })

    it('does not mark items dirty when markDirty: false is passed', async () => {
      const items = [
        { id: 'item-active' as ItemId, text: 'active note' } as unknown as VaultDoc,
        { id: 'item-del-1' as ItemId, deleted: true } as unknown as VaultDoc,
      ]

      changeDocumentMock.mockResolvedValue(true)

      await operations.storeItems(items, { markDirty: false })

      expect(removeItemIdsMock).toHaveBeenCalledWith(['item-del-1'])
      expect(addItemIdsMock).toHaveBeenCalledWith(['item-active'])
      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
    })

    it('handles mixed batch of active and deleted items appropriately by default', async () => {
      const items = [
        { id: 'item-active' as ItemId, text: 'active note' } as unknown as VaultDoc,
        { id: 'item-deleted' as ItemId, deleted: true } as unknown as VaultDoc,
      ]

      changeDocumentMock.mockResolvedValue(true)

      await operations.storeItems(items)

      expect(removeItemIdsMock).toHaveBeenCalledWith(['item-deleted'])
      expect(addItemIdsMock).toHaveBeenCalledWith(['item-active'])
      expect(markDocumentDirtyMock).toHaveBeenCalledTimes(2)
      expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-active')
      expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-deleted')
    })

    it('handles failed deleted items gracefully without modifying index', async () => {
      const items = [
        { id: 'item-del-fail' as ItemId, deleted: true } as unknown as VaultDoc,
      ]

      changeDocumentMock.mockResolvedValue(false)
      getAutomergeItemMock.mockResolvedValue({ id: 'item-del-fail' as ItemId, deleted: false })

      await operations.storeItems(items)

      expect(removeItemIdsMock).not.toHaveBeenCalled()
      expect(addItemIdsMock).not.toHaveBeenCalled()
      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      expect(getAutomergeItemMock).toHaveBeenCalledWith('item-del-fail')
      expect(emitMock).toHaveBeenCalledWith({
        type: 'itemUpdated',
        id: 'item-del-fail',
        item: { id: 'item-del-fail', deleted: false },
      })
    })
  })

  describe('recreateOversizedItem', () => {
    it('creates new document with clean history, soft-deletes old item, unquarantines, and returns new ID', async () => {
      changeDocumentMock.mockResolvedValue(true)
      const localItem = { id: 'item-1' as ItemId, type: 'note', text: 'survived content' } as unknown as VaultDoc
      getAutomergeItemMock.mockResolvedValue(localItem)

      const newItemId = await operations.recreateOversizedItem('item-1' as ItemId)

      expect(typeof newItemId).toBe('string')
      expect(newItemId).not.toBe('item-1')
      expect(getAutomergeItemMock).toHaveBeenCalledWith('item-1')
      expect(addItemIdsMock).toHaveBeenCalledWith([newItemId])
      expect(removeItemIdsMock).toHaveBeenCalledWith(['item-1'])
      expect(markDocumentDirtyMock).toHaveBeenCalledWith(newItemId)
      expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-1')
      expect(emitMock).toHaveBeenCalledWith({
        type: 'itemUpdated',
        id: 'item-1',
        item: null,
      })
      expect(emitMock).toHaveBeenCalledWith({
        type: 'itemUpdated',
        id: newItemId,
        item: expect.objectContaining({ id: newItemId, text: 'survived content' }),
      })
    })

    it('throws error if item is not found locally', async () => {
      getAutomergeItemMock.mockResolvedValue(null)

      await expect(operations.recreateOversizedItem('missing-item' as ItemId)).rejects.toThrow('No local item found')
    })
  })

  describe('applyServerDeletes', () => {
    const id = 'item-1' as ItemId

    it('stores the doc\'s delete before the index records it, without marking it for a push', async () => {
      const doc: Record<string, unknown> = { id, name: 'Alice' }
      changeDocumentMock.mockImplementation(async (_itemId: ItemId, change: (draft: any) => void) => {
        change(doc)
        return true
      })

      expect(await operations.applyServerDeletes([id])).toEqual([])

      expect(doc.deleted).toBe(true)
      expect(flushToStorageMock.mock.invocationCallOrder[0])
        .toBeLessThan(removeItemIdsMock.mock.invocationCallOrder[0])
      expect(removeItemIdsMock).toHaveBeenCalledWith([id])
      expect(markDocumentDirtyMock).not.toHaveBeenCalled()
    })

    it.each([
      { problem: 'won\'t decrypt', unreadable: true },
      { problem: 'has no local data', unreadable: false },
    ])('deletes an item from the index alone when its doc $problem', async ({ unreadable }) => {
      changeDocumentMock.mockResolvedValue(false)
      isLocallyUnreadableMock.mockReturnValue(unreadable)
      hasDataInStorageMock.mockResolvedValue(unreadable)

      expect(await operations.applyServerDeletes([id])).toEqual([])

      expect(removeItemIdsMock).toHaveBeenCalledWith([id])
      expect(forgetPendingChangesMock).toHaveBeenCalledWith(id)
      expect(mockRemoveManualRecoveryEntryByItemId).toHaveBeenCalledWith(recoveryStore, id)
    })

    it('leaves an item whose readable doc couldn\'t take the delete, such as one that loads too slowly', async () => {
      changeDocumentMock.mockResolvedValue(false)

      expect(await operations.applyServerDeletes([id])).toEqual([id])

      expect(removeItemIdsMock).not.toHaveBeenCalled()
      expect(forgetPendingChangesMock).not.toHaveBeenCalled()
      expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
    })
  })

  describe('settings document', () => {
    const settingsId = settingsDocId('account-1')

    it('refuses to force-delete the settings document', async () => {
      await expect(operations.forceDeleteRecoveryItem(settingsId)).rejects.toThrow('account settings document')
      expect(changeDocumentMock).not.toHaveBeenCalled()
    })

    it('refuses to recreate the settings document under a new ID', async () => {
      getAutomergeItemMock.mockResolvedValue({ id: settingsId, prayerGoal: 3 })

      await expect(operations.recreateOversizedItem(settingsId)).rejects.toThrow('account settings document')
      expect(changeDocumentMock).not.toHaveBeenCalled()
    })
  })

  describe('recovery operations', () => {
    describe('forceOverwriteRecoveryItem', () => {
      it('throws if no local item is found', async () => {
        getAutomergeItemMock.mockResolvedValue(null)

        await expect(operations.forceOverwriteRecoveryItem('item-3' as ItemId)).rejects.toThrow(
          'No local item found for item-3. Force delete is available instead.'
        )
      })

      it('throws if local item has error type (validation failed)', async () => {
        getAutomergeItemMock.mockResolvedValue({
          id: 'item-3' as ItemId,
          type: 'error',
          name: 'Corrupt Item',
          description: 'This item could not be parsed.',
        })

        await expect(operations.forceOverwriteRecoveryItem('item-3' as ItemId)).rejects.toThrow(
          'Cannot overwrite with corrupt local item item-3. Force delete is available instead.'
        )

        expect(changeDocumentMock).not.toHaveBeenCalled()
        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
      })

      it('mutates the Automerge document to match local snapshot and clears recovery entry', async () => {
        const localItem = {
          id: 'item-3',
          type: 'person',
          name: 'Local Name',
          prayedFor: ['a', 'b'],
        }
        getAutomergeItemMock.mockResolvedValue(localItem)

        let capturedDoc: any = null
        changeDocumentMock.mockImplementation(
          async (itemId: ItemId, changeCallback: (doc: any) => void) => {
            capturedDoc = {}
            changeCallback(capturedDoc)
            return true
          }
        )

        const mockEntries: any[] = []
        mockReadManualRecoveryEntries.mockResolvedValue(mockEntries)

        await operations.forceOverwriteRecoveryItem('item-3' as ItemId)

        expect(getAutomergeItemMock).toHaveBeenCalledWith('item-3')
        expect(mockRemoveManualRecoveryEntryByItemId).toHaveBeenCalledWith(recoveryStore, 'item-3')
        expect(changeDocumentMock).toHaveBeenCalledWith(
          'item-3',
          expect.any(Function),
          { createIfMissing: true }
        )
        expect(addItemIdsMock).toHaveBeenCalledWith(['item-3'])
        expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-3')

        // Verify the document was mutated properly
        expect(capturedDoc).toEqual({
          id: 'item-3',
          type: 'person',
          name: 'Local Name',
          prayedFor: ['a', 'b'],
        })

        expect(emitMock).toHaveBeenCalledWith({ type: 'recoveryItemsChanged', entries: mockEntries })
      })

      it('keeps a deleted item deleted, leaving its tombstone to replace the server copy', async () => {
        getAutomergeItemMock.mockResolvedValue({ id: 'item-3', type: 'person', deleted: true })

        await operations.forceOverwriteRecoveryItem('item-3' as ItemId)

        expect(changeDocumentMock).not.toHaveBeenCalled()
        expect(addItemIdsMock).not.toHaveBeenCalled()
        expect(removeItemIdsMock).toHaveBeenCalledWith(['item-3'])
        expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-3')
        expect(mockRemoveManualRecoveryEntryByItemId).toHaveBeenCalledWith(recoveryStore, 'item-3')
      })

      it('does not clear recovery state if changeDocument throws', async () => {
        const localItem = { id: 'item-3', type: 'person' }
        getAutomergeItemMock.mockResolvedValue(localItem)
        changeDocumentMock.mockRejectedValue(new Error('Change document failed'))

        await expect(
          operations.forceOverwriteRecoveryItem('item-3' as ItemId)
        ).rejects.toThrow('Change document failed')

        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
      })

      it('throws and leaves recovery state, index and dirty state untouched if the doc cannot be changed', async () => {
        getAutomergeItemMock.mockResolvedValue({ id: 'item-3', type: 'person' })
        changeDocumentMock.mockResolvedValue(false)

        await expect(
          operations.forceOverwriteRecoveryItem('item-3' as ItemId)
        ).rejects.toThrow('Could not open the local copy of item-3')

        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
        expect(addItemIdsMock).not.toHaveBeenCalled()
        expect(markDocumentDirtyMock).not.toHaveBeenCalled()
      })
    })

    describe('forceDeleteRecoveryItem', () => {
      it('sets deleted to true on Automerge doc and removes recovery entry', async () => {
        let capturedDoc: any = null
        changeDocumentMock.mockImplementation(
          async (itemId: ItemId, changeCallback: (doc: any) => void) => {
            capturedDoc = {}
            changeCallback(capturedDoc)
            return true
          }
        )

        await operations.forceDeleteRecoveryItem('item-4' as ItemId)

        expect(changeDocumentMock).toHaveBeenCalledWith(
          'item-4',
          expect.any(Function),
          { createIfMissing: true }
        )
        expect(mockRemoveManualRecoveryEntryByItemId).toHaveBeenCalledWith(recoveryStore, 'item-4')
        expect(removeItemIdsMock).toHaveBeenCalledWith(['item-4'])
        expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-4')

        expect(capturedDoc).toEqual({
          id: 'item-4',
          deleted: true,
        })
      })

      it('does not clear recovery state if changeDocument throws', async () => {
        changeDocumentMock.mockRejectedValue(new Error('Change document failed'))

        await expect(
          operations.forceDeleteRecoveryItem('item-4' as ItemId)
        ).rejects.toThrow('Change document failed')

        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
      })

      it('throws and leaves recovery state, index and dirty state untouched if the doc cannot be marked deleted', async () => {
        // e.g. the sealed local records can't be decrypted, so the doc store refuses to create over them
        changeDocumentMock.mockResolvedValue(false)

        await expect(
          operations.forceDeleteRecoveryItem('item-4' as ItemId)
        ).rejects.toThrow('Replace it from the server first')

        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
        expect(removeItemIdsMock).not.toHaveBeenCalled()
        expect(markDocumentDirtyMock).not.toHaveBeenCalled()
        expect(emitMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'recoveryItemsChanged' }))
      })
    })

    describe('recreateOversizedItem', () => {
      it('throws if no local item is found', async () => {
        getAutomergeItemMock.mockResolvedValue(null)

        await expect(operations.recreateOversizedItem('item-5' as ItemId)).rejects.toThrow(
          'No local item found for item-5 to recreate.'
        )
      })

      it('recreates document, remaps references, clears recovery state, and emits updates', async () => {
        const remapReferences = vi.fn((doc: VaultDoc, oldId: ItemId, newId: ItemId) => (
          Array.isArray(doc.members) && doc.members.includes(oldId)
            ? { members: doc.members.map(member => (member === oldId ? newId : member)) }
            : null
        ))
        const prepareRecreatedDoc = vi.fn((doc: VaultDoc) => ({ ...doc, recreated: true }))
        operations = new ItemOperations({ ...deps, hooks: { remapReferences, prepareRecreatedDoc } })
        changeDocumentMock.mockResolvedValue(true)
        const localItem = { id: 'item-5', type: 'note', text: 'hello' }
        getAutomergeItemMock.mockImplementation(async (id: string) => {
          if (id === 'item-5') return localItem
          if (id === 'group-1') return { id: 'group-1', type: 'group', members: ['item-5', 'other-item'] }
          return null
        })
        deps.indexManager.listItemIds = vi.fn().mockResolvedValue(['group-1'])
        const mockEntries: any[] = []
        mockReadManualRecoveryEntries.mockResolvedValue(mockEntries)

        const newItemId = await operations.recreateOversizedItem('item-5' as ItemId)

        expect(typeof newItemId).toBe('string')
        expect(newItemId).not.toBe('item-5')
        expect(getAutomergeItemMock).toHaveBeenCalledWith('item-5')
        expect(mockRemoveManualRecoveryEntryByItemId).toHaveBeenCalledWith(recoveryStore, 'item-5')
        expect(markDocumentDirtyMock).toHaveBeenCalledWith(newItemId)
        expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-5')
        expect(emitMock).toHaveBeenCalledWith({ type: 'recoveryItemsChanged', entries: mockEntries })
        expect(emitMock).toHaveBeenCalledWith({ type: 'itemUpdated', id: 'item-5', item: null })
        expect(emitMock).toHaveBeenCalledWith({
          type: 'itemUpdated',
          id: newItemId,
          item: expect.objectContaining({ id: newItemId, text: 'hello', recreated: true }),
        })
        expect(remapReferences).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'group-1' }),
          'item-5',
          newItemId,
        )
        expect(changeDocumentMock).toHaveBeenCalledWith('group-1', expect.any(Function), { knownToExist: true })
        expect(markDocumentDirtyMock).toHaveBeenCalledWith('group-1')
      })

      it('does not clear recovery state if item creation throws', async () => {
        const localItem = { id: 'item-5', type: 'note', text: 'hello' }
        getAutomergeItemMock.mockResolvedValue(localItem)
        changeDocumentMock.mockImplementation(async (id: string) => {
          if (id !== 'item-5') throw new Error('Creation failed')
          return true
        })

        await expect(operations.recreateOversizedItem('item-5' as ItemId)).rejects.toThrow('Creation failed')

        expect(changeDocumentMock).not.toHaveBeenCalledWith('item-5', expect.anything(), expect.anything())
        expect(removeItemIdsMock).not.toHaveBeenCalled()
        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
      })

      it('does not delete or unquarantine the old item when the new document cannot be created', async () => {
        getAutomergeItemMock.mockResolvedValue({ id: 'item-1', type: 'note', text: 'hello' })
        changeDocumentMock.mockImplementation(async (id: string) => id === 'item-1')

        await expect(operations.recreateOversizedItem('item-1' as ItemId)).rejects.toThrow('Failed to recreate')

        expect(changeDocumentMock).not.toHaveBeenCalledWith('item-1', expect.anything(), expect.anything())
        expect(removeItemIdsMock).not.toHaveBeenCalled()
        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
        expect(markDocumentDirtyMock).not.toHaveBeenCalledWith('item-1')
      })

      it('retires the new document and leaves the old item untouched when indexing fails', async () => {
        getAutomergeItemMock.mockResolvedValue({ id: 'item-1', type: 'note', text: 'hello' })
        changeDocumentMock.mockResolvedValue(true)
        addItemIdsMock.mockRejectedValue(new Error('Index failed'))

        await expect(operations.recreateOversizedItem('item-1' as ItemId)).rejects.toThrow('Index failed')

        expect(changeDocumentMock).not.toHaveBeenCalledWith('item-1', expect.anything(), expect.anything())
        const newId = changeDocumentMock.mock.calls[0][0]
        expect(newId).not.toBe('item-1')
        expect(changeDocumentMock).toHaveBeenCalledTimes(2)
        expect(changeDocumentMock).toHaveBeenLastCalledWith(newId, expect.any(Function), { knownToExist: true })
        expect(removeItemIdsMock).not.toHaveBeenCalled()
        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
      })

      it('finalises a previous recreation without creating a new item when the source is already deleted', async () => {
        getAutomergeItemMock.mockResolvedValue({ id: 'item-1', type: 'note', deleted: true })

        const result = await operations.recreateOversizedItem('item-1' as ItemId)

        expect(result).toBe('item-1')
        expect(changeDocumentMock).not.toHaveBeenCalled()
        expect(addItemIdsMock).not.toHaveBeenCalled()
        expect(removeItemIdsMock).toHaveBeenCalledWith(['item-1'])
        expect(markDocumentDirtyMock).toHaveBeenCalledWith('item-1')
        expect(mockRemoveManualRecoveryEntryByItemId).toHaveBeenCalledWith(recoveryStore, 'item-1')
        expect(emitMock).toHaveBeenCalledWith({ type: 'itemUpdated', id: 'item-1', item: null })
      })

      it('merges concurrent calls for the same item into one recreation', async () => {
        getAutomergeItemMock.mockResolvedValue({ id: 'item-1', type: 'note', text: 'hello' })
        changeDocumentMock.mockResolvedValue(true)

        const [first, second] = await Promise.all([
          operations.recreateOversizedItem('item-1' as ItemId),
          operations.recreateOversizedItem('item-1' as ItemId),
        ])

        expect(first).toBe(second)
        expect(addItemIdsMock).toHaveBeenCalledTimes(1)
        expect(addItemIdsMock).toHaveBeenCalledWith([first])
      })

      it('does not remove the old item from the index when it cannot be marked deleted', async () => {
        getAutomergeItemMock.mockResolvedValue({ id: 'item-1', type: 'note', text: 'hello' })
        changeDocumentMock.mockImplementation(async (id: string) => id !== 'item-1')

        await expect(operations.recreateOversizedItem('item-1' as ItemId)).rejects.toThrow(
          'could not be marked deleted',
        )

        expect(removeItemIdsMock).not.toHaveBeenCalled()
        expect(mockRemoveManualRecoveryEntryByItemId).not.toHaveBeenCalled()
      })
    })
  })
})

