import { StorageRecoveryService } from './StorageRecoveryService'
import { ClientEventHub } from './SyncEventHub'
import type { ItemId } from '@vault/shared'
import * as storageManager from '../utils/storageManager'
import { SyncSessionState } from './SyncSessionState'
import { ItemSyncState } from './ItemSyncState'
import { createMemoryItemRecords } from './__test__/testUtils'

describe('StorageRecoveryService', () => {
  let clientEventHub: ClientEventHub
  let mockOutbox: any
  let mockDocStore: any
  let mockSnapshotPusher: any
  let mockItemSyncState: any
  let mockMetadataStore: any
  let session: SyncSessionState
  let service: StorageRecoveryService

  beforeEach(() => {
    clientEventHub = new ClientEventHub()
    mockOutbox = {
      markAll: vi.fn().mockResolvedValue(undefined),
    }
    mockDocStore = {
      flushToStorage: vi.fn().mockResolvedValue(undefined),
    }
    mockItemSyncState = {
      save: vi.fn().mockResolvedValue(undefined),
      listPending: vi.fn().mockReturnValue([]),
      listDirty: vi.fn().mockReturnValue(['item-1' as ItemId, 'item-2' as ItemId]),
    }
    mockSnapshotPusher = {
      flushPendingSnapshots: vi.fn().mockResolvedValue(undefined),
    }
    mockMetadataStore = {
      write: vi.fn().mockResolvedValue(undefined),
    }
    session = new SyncSessionState()

    service = new StorageRecoveryService({
      session,
      clientEventHub,
      outbox: mockOutbox,
      docStore: mockDocStore,
      itemSyncState: mockItemSyncState,
      snapshotPusher: mockSnapshotPusher,
      syncMetadata: mockMetadataStore,
    })
  })

  afterEach(() => {
    service.stop()
    storageManager.resetQuotaExceededStatus()
    vi.restoreAllMocks()
  })

  describe('Quota handling', () => {
    const quotaError = () => new DOMException('Quota exceeded', 'QuotaExceededError')

    it('emits quotaExceeded when the retry also hits the quota', async () => {
      const emitSpy = vi.spyOn(clientEventHub, 'emit')
      service.start()

      await expect(storageManager.runStorageOperation(async () => { throw quotaError() })).rejects.toThrow()

      expect(emitSpy).toHaveBeenCalledWith({
        type: 'quotaExceeded',
        message: expect.stringContaining('Storage quota exceeded'),
      })
    })

    it('unregisters its handlers on stop', async () => {
      const emitSpy = vi.spyOn(clientEventHub, 'emit')
      service.start()
      service.stop()

      await expect(storageManager.runStorageOperation(async () => { throw quotaError() })).rejects.toThrow()

      expect(emitSpy).not.toHaveBeenCalled()
    })
  })

  describe('retrySave', () => {
    it('executes full sequence on success', async () => {
      const emitSpy = vi.spyOn(clientEventHub, 'emit')
      const resetSpy = vi.spyOn(storageManager, 'resetQuotaExceededStatus')

      const result = await service.retrySave()

      expect(result.success).toBe(true)
      // Stored and removed again, in a transaction each
      expect(mockMetadataStore.write.mock.calls).toEqual([
        [{ put: { __quota_probe__: expect.any(Number) } }],
        [{ delete: ['__quota_probe__'] }],
      ])
      expect(mockDocStore.flushToStorage).toHaveBeenCalledWith(['item-1'])
      expect(mockDocStore.flushToStorage).toHaveBeenCalledWith(['item-2'])

      expect(mockOutbox.markAll).toHaveBeenCalledWith(['item-1', 'item-2'])

      expect(mockItemSyncState.save).toHaveBeenCalled()
      expect(mockSnapshotPusher.flushPendingSnapshots).toHaveBeenCalled()

      expect(resetSpy).toHaveBeenCalledTimes(1)
      expect(emitSpy).toHaveBeenCalledWith({ type: 'quotaResolved' })
    })

    it('saves each pending or dirty item once', async () => {
      mockItemSyncState.listPending.mockReturnValue(['edited' as ItemId, 'item-1' as ItemId])

      await service.retrySave()

      expect(mockDocStore.flushToStorage.mock.calls).toEqual([[['edited']], [['item-1']], [['item-2']]])
      expect(mockOutbox.markAll).toHaveBeenCalledWith(['edited', 'item-1', 'item-2'])
    })

    it('saves an edit whose doc and pending mark both failed to save, once storage has room', async () => {
      const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
      const edited = 'edited' as ItemId
      const records = createMemoryItemRecords()
      const itemSyncState = new ItemSyncState({ db: records.db, session })
      mockOutbox.markAll.mockImplementation((itemIds: ItemId[]) => itemSyncState.markPending(itemIds))
      service = new StorageRecoveryService({
        session,
        clientEventHub,
        outbox: mockOutbox,
        docStore: mockDocStore,
        itemSyncState,
        snapshotPusher: mockSnapshotPusher,
        syncMetadata: mockMetadataStore,
      })
      records.db.update.mockRejectedValueOnce(quotaErr)
      await expect(itemSyncState.markPending([edited])).rejects.toBe(quotaErr)
      expect(records.get(edited)).toBeUndefined()

      mockDocStore.flushToStorage.mockRejectedValueOnce(quotaErr)
      expect((await service.retrySave()).success).toBe(false)
      expect(records.get(edited)).toBeUndefined()

      expect(await service.retrySave()).toEqual({ success: true })
      expect(mockDocStore.flushToStorage).toHaveBeenLastCalledWith([edited])
      expect(records.get(edited)?.pending).toBeDefined()
    })

    it('returns failure when storage probe fails with QuotaExceededError', async () => {
      const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
      mockMetadataStore.write.mockRejectedValueOnce(quotaErr)

      const result = await service.retrySave()

      expect(result.success).toBe(false)
      expect(result.error).toContain('still exceeded')
      expect(mockDocStore.flushToStorage).not.toHaveBeenCalled()
    })

    it('rethrows a probe failure that is not a quota error', async () => {
      mockMetadataStore.write.mockRejectedValueOnce(new Error('Disk read error'))

      const result = await service.retrySave()

      expect(result).toEqual({ success: false, error: 'Disk read error' })
      expect(mockDocStore.flushToStorage).not.toHaveBeenCalled()
    })

    it('returns failure when saving documents throws QuotaExceededError', async () => {
      const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
      mockDocStore.flushToStorage.mockRejectedValueOnce(quotaErr)

      const result = await service.retrySave()

      expect(result.success).toBe(false)
      expect(result.error).toContain('still exceeded while saving documents')
    })

    it("sees a quota error inside the AggregateError the docs' flush throws", async () => {
      const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
      mockDocStore.flushToStorage.mockRejectedValueOnce(new AggregateError([quotaErr], 'flush: 1 of 1 document save(s) failed'))

      const result = await service.retrySave()

      expect(result.success).toBe(false)
      expect(result.error).toContain('still exceeded while saving documents')
    })

    it('continues saving other documents if a non-quota error occurs on one document', async () => {
      mockDocStore.flushToStorage.mockRejectedValueOnce(new Error('Doc parse failure'))

      const result = await service.retrySave()

      expect(result.success).toBe(true)
      expect(mockDocStore.flushToStorage).toHaveBeenCalledWith(['item-1'])
      expect(mockDocStore.flushToStorage).toHaveBeenCalledWith(['item-2'])
    })

    it('returns failure when saving sync records throws QuotaExceededError', async () => {
      const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
      mockItemSyncState.save.mockRejectedValueOnce(quotaErr)

      const result = await service.retrySave()

      expect(result.success).toBe(false)
      expect(result.error).toContain('still exceeded while saving sync records')
    })

    it('handles unexpected errors gracefully and returns error message', async () => {
      mockItemSyncState.save.mockRejectedValueOnce(new Error('Database corrupted'))

      const result = await service.retrySave()

      expect(result.success).toBe(false)
      expect(result.error).toBe('Database corrupted')
    })

    it('does not flush snapshots while offline', async () => {
      session.setOnline(false)

      const result = await service.retrySave()

      expect(result.success).toBe(true)
      expect(mockSnapshotPusher.flushPendingSnapshots).not.toHaveBeenCalled()
    })
  })
})
