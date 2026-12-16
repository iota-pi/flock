import type { Mock } from 'vitest'
import type { DocumentId } from '@automerge/automerge-repo/slim'
import type { ItemId } from '@vault/shared'
import { ItemRecoveryService } from './ItemRecoveryService'
import { toDocumentIdFromItemId } from './utils/automerge'

describe('ItemRecoveryService', () => {
  let mockRepoManager: any
  let mockDocStore: any
  let mockRecoveryManager: any
  let mockSnapshotSchedule: any
  let mockSnapshotPusher: any
  let mockReconciler: any
  let mockItemOperations: any
  let mockPuller: any
  let mockOrchestrator: any
  let mockItemSyncState: any
  let mockManifestSyncManager: any
  let onLocalCopyDiscarded: Mock<(documentId: DocumentId) => void>
  let service: ItemRecoveryService

  beforeEach(() => {
    mockRepoManager = {
      repo: { delete: vi.fn() },
      storage: { removeRange: vi.fn().mockResolvedValue(undefined) },
    }
    mockDocStore = {
      hasDataInStorage: vi.fn().mockResolvedValue(true),
      readLoadedDoc: vi.fn().mockReturnValue(undefined),
    }
    mockRecoveryManager = {
      unquarantine: vi.fn().mockResolvedValue(undefined),
    }
    mockSnapshotSchedule = {
      markItemDirty: vi.fn(),
    }
    mockSnapshotPusher = {
      clearOversized: vi.fn(),
    }
    mockReconciler = { reconcile: vi.fn() }
    mockItemOperations = {
      recreateOversizedItem: vi.fn().mockResolvedValue('item-new'),
    }
    mockPuller = {
      rewind: vi.fn().mockResolvedValue(undefined),
      hasImmediatePendingPulls: vi.fn().mockReturnValue(false),
    }
    mockOrchestrator = {
      pollNow: vi.fn().mockResolvedValue(true),
      runBetweenPolls: vi.fn((task: () => Promise<void>) => task()),
    }
    // The server's snapshot merges in the poll, unless a test says otherwise
    mockItemSyncState = {
      resetBaseVersion: vi.fn().mockResolvedValue(undefined),
      getBaseVersion: vi.fn().mockReturnValue(1),
    }
    mockManifestSyncManager = {
      ask: vi.fn(),
      isMissingFromServer: vi.fn().mockReturnValue(false),
    }
    onLocalCopyDiscarded = vi.fn()
    service = new ItemRecoveryService({
      repoManager: mockRepoManager,
      docStore: mockDocStore,
      recoveryManager: mockRecoveryManager,
      snapshotSchedule: mockSnapshotSchedule,
      snapshotPusher: mockSnapshotPusher,
      reconciler: mockReconciler,
      orchestrator: mockOrchestrator,
      puller: mockPuller,
      itemSyncState: mockItemSyncState,
      manifestSyncManager: mockManifestSyncManager,
      itemOperations: mockItemOperations,
      onLocalCopyDiscarded,
    })
  })

  describe('replaceFromServer', () => {
    it('replaces an unreadable document with the server\'s copy', async () => {
      const itemId = 'item-unreadable' as ItemId
      const documentId = toDocumentIdFromItemId(itemId)

      await service.replaceFromServer(itemId)

      expect(mockRepoManager.repo.delete).toHaveBeenCalledWith(documentId)
      expect(mockRepoManager.storage.removeRange).toHaveBeenCalledWith([documentId])
      expect(onLocalCopyDiscarded).toHaveBeenCalledWith(documentId)
      expect(mockReconciler.reconcile).toHaveBeenCalledWith(itemId, { fetch: true })
      expect(mockManifestSyncManager.ask).toHaveBeenCalledWith(expect.objectContaining({ mode: 'now', until: 'fetched' }))
      expect(mockRepoManager.storage.removeRange.mock.invocationCallOrder[0])
        .toBeLessThan(mockOrchestrator.pollNow.mock.invocationCallOrder[0])
      expect(mockRecoveryManager.unquarantine).toHaveBeenCalledWith(itemId)
    })

    it('rewinds the log before it removes the local copy, and removes nothing if that fails', async () => {
      await service.replaceFromServer('item-1' as ItemId)

      expect(mockPuller.rewind.mock.invocationCallOrder[0])
        .toBeLessThan(mockRepoManager.repo.delete.mock.invocationCallOrder[0])

      mockRepoManager.repo.delete.mockClear()
      mockRepoManager.storage.removeRange.mockClear()
      mockPuller.rewind.mockRejectedValueOnce(new Error('disk full'))
      await expect(service.replaceFromServer('item-1' as ItemId)).rejects.toThrow('disk full')

      expect(mockRepoManager.repo.delete).not.toHaveBeenCalled()
      expect(mockRepoManager.storage.removeRange).not.toHaveBeenCalled()
    })

    it('resets the base version before it removes the local copy, and removes nothing if that fails', async () => {
      await service.replaceFromServer('item-1' as ItemId)

      expect(mockItemSyncState.resetBaseVersion).toHaveBeenCalledWith('item-1')
      expect(mockItemSyncState.resetBaseVersion.mock.invocationCallOrder[0])
        .toBeLessThan(mockRepoManager.repo.delete.mock.invocationCallOrder[0])

      mockRepoManager.repo.delete.mockClear()
      mockItemSyncState.resetBaseVersion.mockRejectedValueOnce(new Error('disk full'))
      await expect(service.replaceFromServer('item-1' as ItemId)).rejects.toThrow('disk full')

      expect(mockRepoManager.repo.delete).not.toHaveBeenCalled()
    })

    it('only fetches the item again when its copy has loaded, such as after an earlier try restored it', async () => {
      mockDocStore.readLoadedDoc.mockReturnValue({ title: 'restored' })

      await service.replaceFromServer('item-1' as ItemId)

      expect(mockPuller.rewind).not.toHaveBeenCalled()
      expect(mockRepoManager.storage.removeRange).not.toHaveBeenCalled()
      expect(mockItemSyncState.resetBaseVersion).toHaveBeenCalledWith('item-1')
      expect(mockReconciler.reconcile).toHaveBeenCalledWith('item-1', { fetch: true })
      expect(mockRecoveryManager.unquarantine).toHaveBeenCalledWith('item-1')
    })

    it('keeps the item quarantined when the server has no copy to replace it with', async () => {
      mockDocStore.hasDataInStorage.mockResolvedValueOnce(false)

      await expect(service.replaceFromServer('item-gone' as ItemId)).rejects.toThrow(/could not be downloaded/)

      expect(mockRecoveryManager.unquarantine).not.toHaveBeenCalled()
    })

    it('keeps the item quarantined when the poll fails or can\'t run, though a copy is in storage', async () => {
      mockOrchestrator.pollNow.mockResolvedValueOnce(false)

      await expect(service.replaceFromServer('item-1' as ItemId)).rejects.toThrow(/could not be downloaded/)

      expect(mockRecoveryManager.unquarantine).not.toHaveBeenCalled()
    })

    it.each([
      { copy: 'the log restored', loaded: undefined },
      { copy: 'was left from before', loaded: { title: 'leftover' } },
    ])('keeps the item quarantined when its copy $copy but the server\'s snapshot didn\'t merge', async ({ loaded }) => {
      mockDocStore.readLoadedDoc.mockReturnValue(loaded)
      mockItemSyncState.getBaseVersion.mockReturnValue(0)

      await expect(service.replaceFromServer('item-1' as ItemId)).rejects.toThrow(/could not be downloaded/)

      expect(mockRecoveryManager.unquarantine).not.toHaveBeenCalled()
    })

    it('releases an item the log restored when the server has no snapshot of it', async () => {
      mockItemSyncState.getBaseVersion.mockReturnValue(0)
      mockManifestSyncManager.isMissingFromServer.mockReturnValue(true)

      await service.replaceFromServer('item-1' as ItemId)

      expect(mockRecoveryManager.unquarantine).toHaveBeenCalledWith('item-1')
    })

    it('reads every page of the log before it looks for the item', async () => {
      mockPuller.hasImmediatePendingPulls.mockReturnValueOnce(true)

      await service.replaceFromServer('item-1' as ItemId)

      expect(mockOrchestrator.pollNow).toHaveBeenCalledTimes(2)
      expect(mockOrchestrator.pollNow.mock.invocationCallOrder[1])
        .toBeLessThan(mockDocStore.hasDataInStorage.mock.invocationCallOrder[0])
    })
  })

  describe('restoreMissing', () => {
    const itemId = 'item-missing' as ItemId

    it('rewinds the log before fetching the item, and only fetches it after that', async () => {
      await service.restoreMissing(itemId)
      await service.restoreMissing(itemId)

      expect(mockPuller.rewind).toHaveBeenCalledTimes(1)
      expect(mockItemSyncState.resetBaseVersion).toHaveBeenCalledTimes(1)
      expect(mockReconciler.reconcile).toHaveBeenCalledTimes(2)
      expect(mockReconciler.reconcile).toHaveBeenCalledWith(itemId, { fetch: true })
      expect(mockPuller.rewind.mock.invocationCallOrder[0])
        .toBeLessThan(mockReconciler.reconcile.mock.invocationCallOrder[0])
    })

    it('doesn\'t rewind again for an item being replaced, whose fetch reports it missing', async () => {
      await service.replaceFromServer(itemId)
      await service.restoreMissing(itemId)

      expect(mockPuller.rewind).toHaveBeenCalledTimes(1)
    })

    it('leaves the item missing when the rewind fails, and tries again when it\'s next read', async () => {
      mockPuller.rewind.mockRejectedValueOnce(new Error('disk full'))

      await service.restoreMissing(itemId)
      expect(mockReconciler.reconcile).not.toHaveBeenCalled()

      await service.restoreMissing(itemId)
      expect(mockPuller.rewind).toHaveBeenCalledTimes(2)
      expect(mockReconciler.reconcile).toHaveBeenCalledTimes(1)
    })
  })

  describe('retryRecoveryItem', () => {
    it('releases a quarantined item, pushes its snapshot again and fetches the server copy', async () => {
      await service.retryRecoveryItem('item-1' as ItemId)

      expect(mockRecoveryManager.unquarantine).toHaveBeenCalledWith('item-1')
      expect(mockSnapshotPusher.clearOversized).toHaveBeenCalledWith('item-1')
      expect(mockSnapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-1', 0)
      expect(mockReconciler.reconcile).toHaveBeenCalledWith('item-1', { fetch: true })
    })
  })

  describe('recreateOversizedItem', () => {
    it('copies the item and makes the old item tombstone due now', async () => {
      const newItemId = await service.recreateOversizedItem('item-big' as ItemId)

      expect(newItemId).toBe('item-new')
      expect(mockItemOperations.recreateOversizedItem).toHaveBeenCalledWith('item-big')
      expect(mockSnapshotPusher.clearOversized).toHaveBeenCalledWith('item-big')
      expect(mockSnapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-big', 0)
    })
  })
})
