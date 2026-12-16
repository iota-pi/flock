import type { Mock } from 'vitest'
import type { ItemId } from '@vault/shared'
import { IncomingChanges, type IncomingChangesDeps } from './IncomingChanges'

type AnyMock = Mock<(...args: any[]) => any>

const ITEM = 'item-1' as ItemId
const DELETED = 'item-2' as ItemId
const SETTINGS = 'settings' as ItemId
const SERVER_HEADS = ['a']
const HEADS_AFTER = ['b']

describe('IncomingChanges', () => {
  let itemSyncState: { getServerHeads: AnyMock; setServerHeads: AnyMock; isPending: AnyMock; recordPulledChange: AnyMock }
  let docStore: { applyIncomingChanges: AnyMock; flushToStorage: AnyMock; getAutomergeItem: AnyMock }
  let indexManager: { addItemIds: AnyMock; removeItemIds: AnyMock }
  let incoming: IncomingChanges

  beforeEach(() => {
    itemSyncState = {
      getServerHeads: vi.fn().mockReturnValue(SERVER_HEADS),
      setServerHeads: vi.fn(),
      isPending: vi.fn().mockReturnValue(false),
      recordPulledChange: vi.fn(),
    }
    docStore = {
      flushToStorage: vi.fn().mockResolvedValue(undefined),
      getAutomergeItem: vi.fn(async (itemId: ItemId) => ({ id: itemId })),
      applyIncomingChanges: vi.fn(async (_itemId: ItemId, _bytes: Uint8Array, onApplied?: (heads: { headsBefore: string[]; headsAfter: string[] }) => void) => {
        onApplied?.({ headsBefore: SERVER_HEADS, headsAfter: HEADS_AFTER })
        return { status: 'applied', addedChanges: true }
      }),
    }
    indexManager = {
      addItemIds: vi.fn().mockResolvedValue(undefined),
      removeItemIds: vi.fn().mockResolvedValue(undefined),
    }
    incoming = new IncomingChanges({
      docStore: docStore as unknown as IncomingChangesDeps['docStore'],
      indexManager,
      itemSyncState,
      onItemApplied: vi.fn(),
      isUnindexed: itemId => itemId === SETTINGS,
    })
  })

  it('moves server heads with the doc for an item that matched them', async () => {
    await incoming.apply(ITEM, new Uint8Array())

    expect(itemSyncState.isPending).toHaveBeenCalledWith(ITEM)
    expect(itemSyncState.setServerHeads).toHaveBeenCalledWith(ITEM, HEADS_AFTER)
  })

  it("doesn't move server heads for a pending item", async () => {
    itemSyncState.isPending.mockReturnValue(true)

    await incoming.apply(ITEM, new Uint8Array())

    expect(itemSyncState.setServerHeads).not.toHaveBeenCalled()
  })

  it('records pulled changes (S2) for a doc that gained them, as the row applies', async () => {
    await incoming.apply(ITEM, new Uint8Array())

    expect(itemSyncState.recordPulledChange).toHaveBeenCalledExactlyOnceWith(ITEM)
  })

  it("doesn't record pulled changes for a row the doc already had", async () => {
    docStore.applyIncomingChanges.mockResolvedValueOnce({ status: 'applied', addedChanges: false })

    await incoming.apply(ITEM, new Uint8Array())

    expect(itemSyncState.recordPulledChange).not.toHaveBeenCalled()
  })

  describe('indexApplied', () => {
    it('stores the applied docs, then indexes the live items and tombstones the deleted ones', async () => {
      docStore.getAutomergeItem.mockImplementation(async (itemId: ItemId) => ({ id: itemId, deleted: itemId === DELETED }))
      await incoming.apply(ITEM, new Uint8Array())
      await incoming.apply(DELETED, new Uint8Array())

      await incoming.indexApplied()

      expect(docStore.flushToStorage).toHaveBeenCalledWith([ITEM, DELETED])
      expect(indexManager.addItemIds).toHaveBeenCalledWith([ITEM])
      expect(indexManager.removeItemIds).toHaveBeenCalledWith([DELETED])
      expect(docStore.flushToStorage.mock.invocationCallOrder[0])
        .toBeLessThan(indexManager.addItemIds.mock.invocationCallOrder[0])
    })

    it('indexes each item once', async () => {
      await incoming.apply(ITEM, new Uint8Array())
      await incoming.indexApplied()
      await incoming.indexApplied()

      expect(indexManager.addItemIds).toHaveBeenCalledTimes(1)
    })

    it('only stores items kept out of the index and echoed ones, and leaves out items with missing dependencies', async () => {
      await incoming.apply(SETTINGS, new Uint8Array())
      docStore.applyIncomingChanges.mockResolvedValueOnce({ status: 'missingDeps' })
      await incoming.apply(ITEM, new Uint8Array())

      await incoming.indexApplied([DELETED])

      expect(docStore.flushToStorage).toHaveBeenCalledExactlyOnceWith([SETTINGS, DELETED])
      expect(docStore.getAutomergeItem).not.toHaveBeenCalled()
      expect(indexManager.addItemIds).not.toHaveBeenCalled()
    })

    it("doesn't index an item whose doc failed to store, and keeps it for the next call", async () => {
      docStore.flushToStorage.mockRejectedValueOnce(new Error('disk full'))
      await incoming.apply(ITEM, new Uint8Array())

      await expect(incoming.indexApplied()).rejects.toThrow('disk full')
      expect(indexManager.addItemIds).not.toHaveBeenCalled()

      await incoming.indexApplied()
      expect(indexManager.addItemIds).toHaveBeenCalledWith([ITEM])
    })

    it('runs one call at a time, so an older read never lists an item a newer one tombstoned', async () => {
      const liveRead = Promise.withResolvers<unknown>()
      docStore.getAutomergeItem.mockReturnValueOnce(liveRead.promise)
      await incoming.apply(ITEM, new Uint8Array())
      const first = incoming.indexApplied()
      await vi.waitFor(() => expect(docStore.getAutomergeItem).toHaveBeenCalledTimes(1))

      docStore.getAutomergeItem.mockResolvedValue({ id: ITEM, deleted: true })
      await incoming.apply(ITEM, new Uint8Array())
      const second = incoming.indexApplied()
      await new Promise(resolve => setTimeout(resolve, 0))
      liveRead.resolve({ id: ITEM })
      await Promise.all([first, second])

      expect(indexManager.addItemIds).toHaveBeenCalledTimes(1)
      expect(indexManager.removeItemIds.mock.invocationCallOrder[0])
        .toBeGreaterThan(indexManager.addItemIds.mock.invocationCallOrder[0])
    })
  })
})
