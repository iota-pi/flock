import { ManifestHydrator, REPEATED_ERROR_LIMIT, type FetchOutcome } from './ManifestHydrator'
import type { ItemId } from '@vault/shared'

import { createMockKeyProvider, createMockVault } from './__test__/testUtils'
import { spyOnExports } from '../../test/moduleMocks'
import { MissingKeyError } from './utils/decryptWithKeyResolution'
import * as decryptWithKeyResolutionModule from './utils/decryptWithKeyResolution'
import { SYNC_BATCH_SIZES } from '../shared/syncConfig'
import { AbortError } from '../utils/abort'

const mockVault = createMockVault()
const keys = createMockKeyProvider(mockVault)
const {
  decryptBytes: mockDecryptBytes,
  decryptObject: mockDecryptObject,
} = mockVault

beforeEach(() => {
  spyOnExports(decryptWithKeyResolutionModule, {
    decryptWithKeyResolution: async (_keys: unknown, cryptoResult: any) => {
      return mockDecryptBytes(cryptoResult)
    },
  })
})

/** Fetches the items' snapshots, returning what came of each */
async function fetchAll(
  hydrator: ManifestHydrator,
  itemIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, FetchOutcome>> {
  const all: Record<string, FetchOutcome> = {}
  for await (const outcomes of hydrator.fetchSnapshots(itemIds as ItemId[], signal)) {
    Object.assign(all, Object.fromEntries(outcomes))
  }
  return all
}

describe('ManifestHydrator', () => {
  let hydrator: ManifestHydrator
  let mockApiClient: any
  let mockDocStore: any
  let mockIndexManager: any
  let mockItemSyncState: any
  let mockSnapshotSchedule: any
  let storeItemsSpy: any
  let applyServerDeletesSpy: any
  let onDecryptionFailureSpy: any
  let onItemsSettledSpy: any

  beforeEach(() => {
    vi.clearAllMocks()
    mockVault.reset()

    mockApiClient = {
      fetchSnapshotsByIds: vi.fn(),
    }
    mockDocStore = {
      hydrateAutomergeDocumentBinary: vi.fn(),
      flushToStorage: vi.fn().mockResolvedValue(undefined),
      readLoadedDoc: vi.fn(),
    }
    mockIndexManager = {
      listItemIds: vi.fn().mockResolvedValue([]),
      listTombstoneIds: vi.fn().mockResolvedValue([]),
      addItemIds: vi.fn().mockResolvedValue(undefined),
      removeItemIds: vi.fn().mockResolvedValue(undefined),
    }
    mockItemSyncState = {
      recordMerged: vi.fn().mockResolvedValue(undefined),
    }
    mockSnapshotSchedule = {
      markItemDirty: vi.fn(),
    }
    storeItemsSpy = vi.fn().mockResolvedValue([])
    applyServerDeletesSpy = vi.fn().mockResolvedValue([])
    onDecryptionFailureSpy = vi.fn()
    onItemsSettledSpy = vi.fn()

    hydrator = new ManifestHydrator({
      accountId: 'acc-test',
      apiClient: mockApiClient,
      docStore: mockDocStore,
      indexManager: mockIndexManager,
      itemSyncState: mockItemSyncState,
      snapshotSchedule: mockSnapshotSchedule,
      keys,
      storeItems: storeItemsSpy,
      applyServerDeletes: applyServerDeletesSpy,
      session: { isShutdown: false },
      onDecryptionFailure: onDecryptionFailureSpy,
      onItemsSettled: onItemsSettledSpy,
    })
  })

  describe('fetchSnapshots', () => {
    function createHydrator(session: { isShutdown: boolean }) {
      return new ManifestHydrator({
        accountId: 'acc-test',
        apiClient: mockApiClient,
        docStore: mockDocStore,
        indexManager: mockIndexManager,
        itemSyncState: mockItemSyncState,
        snapshotSchedule: mockSnapshotSchedule,
        keys,
        storeItems: storeItemsSpy,
        applyServerDeletes: applyServerDeletesSpy,
        session,
      })
    }

    beforeEach(() => {
      mockIndexManager.listItemIds = vi.fn().mockResolvedValue(['item-known'])
      mockIndexManager.listTombstoneIds = vi.fn().mockResolvedValue([])
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({ items: [] })
    })

    it('fetches the items\' snapshots', async () => {
      const signal = new AbortController().signal

      await fetchAll(hydrator, ['item-known'], signal)

      expect(mockApiClient.fetchSnapshotsByIds).toHaveBeenCalledWith(
        { account: 'acc-test', itemIds: ['item-known'] },
        { signal },
      )
    })

    it('settles the items whose server copy merged, leaving out the ones that failed', async () => {
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
        items: [
          { item: 'item-known', snapshot: { iv: 'iv', cipher: 'c' } },
          { item: 'item-bad', snapshot: { iv: 'iv', cipher: 'bad' } },
        ],
      })
      // In the order the items arrive: the second fails to decrypt
      mockDecryptBytes.mockResolvedValueOnce(new Uint8Array([1])).mockResolvedValueOnce(null)
      mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({ hasLocalChanges: false })

      await fetchAll(hydrator, ['item-known', 'item-bad'])

      expect(onItemsSettledSpy.mock.calls).toEqual([[['item-known']]])
    })

    it('reports the fetched row\'s version when its snapshot fails to decrypt', async () => {
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
        items: [{ item: 'item-bad', version: 6, snapshot: { iv: 'iv', cipher: 'bad' } }],
      })
      mockDecryptBytes.mockResolvedValue(null)

      await fetchAll(hydrator, ['item-bad'])

      expect(onDecryptionFailureSpy).toHaveBeenCalledWith('item-bad', expect.any(Error), 6)
    })

    it('tells the items that may still merge at another try from the ones it quarantined', async () => {
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
        items: ['item-known', 'item-bad', 'item-broken'].map(item => ({ item, snapshot: { iv: 'iv', cipher: item } })),
      })
      mockDecryptBytes.mockImplementation(async ({ cipher }) => (cipher === 'item-bad' ? null : new Uint8Array([1])))
      mockDocStore.hydrateAutomergeDocumentBinary.mockImplementation(async (itemId: string) => {
        if (itemId === 'item-broken') throw new Error('corrupt')
        return { hasLocalChanges: false }
      })
      const itemIds = ['item-known', 'item-bad', 'item-broken', 'item-left-out']

      for (let errors = 1; errors < REPEATED_ERROR_LIMIT; errors += 1) {
        expect(await fetchAll(hydrator, itemIds)).toEqual({
          'item-known': 'merged', 'item-bad': 'quarantined', 'item-broken': 'unmerged', 'item-left-out': 'unmerged',
        })
      }
      expect(await fetchAll(hydrator, itemIds)).toMatchObject({ 'item-broken': 'quarantined', 'item-left-out': 'unmerged' })
    })

    it('never talks to the server once the session is shutting down', async () => {
      await expect(fetchAll(createHydrator({ isShutdown: true }), ['item-known'])).rejects.toThrow(AbortError)

      expect(mockApiClient.fetchSnapshotsByIds).not.toHaveBeenCalled()
    })
  })

  describe('hydrateRemoteItem', () => {
    it('returns structured success for active Automerge binary document', async () => {
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: false,
        incomingHeads: ['head-1'],
      })

      const item = {
        item: 'item-binary',
        snapshot: { iv: 'iv-1', cipher: 'c-1' },
      }

      const result = await hydrator.hydrateRemoteItem(
        item as any,
        new Set(['item-binary' as ItemId]),
      )

      expect(result).toEqual({
        status: 'success',
        itemId: 'item-binary',
        hydratedId: 'item-binary',
        merged: { itemId: 'item-binary', version: 1, heads: ['head-1'] },
      })
      // Recorded once the batch's docs are stored
      expect(mockItemSyncState.recordMerged).not.toHaveBeenCalled()
    })

    it('returns no server heads when incomingHeads is missing', async () => {
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: false,
      })

      const item = {
        item: 'item-no-heads',
        snapshot: { iv: 'iv-1', cipher: 'c-1' },
      }

      const result = await hydrator.hydrateRemoteItem(
        item as any,
        new Set(['item-no-heads' as ItemId]),
      )

      expect(result).toEqual({
        status: 'success',
        itemId: 'item-no-heads',
        hydratedId: 'item-no-heads',
        merged: { itemId: 'item-no-heads', version: 1 },
      })
      expect(mockItemSyncState.recordMerged).not.toHaveBeenCalled()
    })

    it('returns structured success with markDirty when Automerge document has local changes', async () => {
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2, 3]))
      mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({
        hasLocalChanges: true,
        incomingHeads: ['head-1'],
      })

      const item = {
        item: 'item-binary-changes',
        version: 3,
        snapshot: { iv: 'iv-1', cipher: 'c-1' },
      }

      const result = await hydrator.hydrateRemoteItem(
        item as any,
        new Set(['item-binary-changes' as ItemId]),
      )

      expect(result).toEqual({
        status: 'success',
        itemId: 'item-binary-changes',
        hydratedId: 'item-binary-changes',
        merged: { itemId: 'item-binary-changes', version: 3, heads: ['head-1'] },
      })
      expect(mockSnapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-binary-changes', 0)
    })

    it('returns structured success for deleted metadata without decryption', async () => {
      const item = {
        item: 'item-deleted-meta',
        version: 5,
        metadata: { deleted: true },
      }

      const result = await hydrator.hydrateRemoteItem(
        item as any,
        new Set(),
      )

      expect(result).toEqual({
        status: 'success',
        itemId: 'item-deleted-meta',
        isServerDelete: true,
        merged: { itemId: 'item-deleted-meta', version: 5 },
      })
      expect(mockDecryptBytes).not.toHaveBeenCalled()
      expect(mockDecryptObject).not.toHaveBeenCalled()
    })

    it('returns decryption_failure when the snapshot cannot be decrypted', async () => {
      mockDecryptBytes.mockResolvedValue(null)

      const item = {
        item: 'item-un-decryptable',
        snapshot: { iv: 'iv-bad', cipher: 'c-bad' },
      }

      const result = await hydrator.hydrateRemoteItem(
        item as any,
        new Set(),
      )

      expect(result.status).toBe('decryption_failure')
      expect(result.itemId).toBe('item-un-decryptable')
      expect((result as any).error.message).toContain('Failed to decrypt')
    })

    it('returns error when Automerge hydration throws', async () => {
      mockDecryptBytes.mockResolvedValue(new Uint8Array([1, 2]))
      mockDocStore.hydrateAutomergeDocumentBinary.mockRejectedValue(new Error('WASM crash'))

      const item = {
        item: 'item-crash',
        snapshot: { iv: 'iv-1', cipher: 'c-1' },
      }

      const result = await hydrator.hydrateRemoteItem(
        item as any,
        new Set(),
      )

      expect(result.status).toBe('error')
      expect(result.itemId).toBe('item-crash')
      expect((result as any).error.message).toBe('WASM crash')
    })
  })

  describe('legacy items', () => {
    const legacyRow = { item: 'item-legacy', cipher: 'legacy-cipher', metadata: { iv: 'legacy-iv', kver: '2' } }
    let decodeLegacyItem: any

    function createHydrator() {
      return new ManifestHydrator({
        accountId: 'acc-test',
        apiClient: mockApiClient,
        docStore: mockDocStore,
        indexManager: mockIndexManager,
        itemSyncState: mockItemSyncState,
        snapshotSchedule: mockSnapshotSchedule,
        keys,
        storeItems: storeItemsSpy,
        applyServerDeletes: applyServerDeletesSpy,
        session: { isShutdown: false },
        onDecryptionFailure: onDecryptionFailureSpy,
        decodeLegacyItem,
      })
    }

    beforeEach(() => {
      decodeLegacyItem = vi.fn().mockResolvedValue({ type: 'person', name: 'Alice' })
    })

    it('decodes rows without a snapshot through the hook', async () => {
      const result = await createHydrator().hydrateRemoteItem(
        { ...legacyRow, version: 4 } as any,
        new Set(),
      )

      expect(decodeLegacyItem).toHaveBeenCalledWith({ ...legacyRow, version: 4 }, expect.objectContaining({ ensureKey: expect.any(Function) }))
      expect(result).toEqual({
        status: 'success',
        itemId: 'item-legacy',
        legacySnapshot: { id: 'item-legacy', type: 'person', name: 'Alice' },
        merged: { itemId: 'item-legacy', version: 4 },
      })
    })

    it('stores decoded items as dirty, so they upload a snapshot', async () => {
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({ items: [legacyRow] })

      const result = await fetchAll(createHydrator(), ['item-legacy'])

      expect(new Set(Object.values(result))).toEqual(new Set(['merged']))
      expect(storeItemsSpy).toHaveBeenCalledTimes(1)
      expect(storeItemsSpy).toHaveBeenCalledWith(
        [{ id: 'item-legacy', type: 'person', name: 'Alice' }],
        { markDirty: true },
      )
    })

    it('lets the hook wait for the key version', async () => {
      mockVault.hasVaultKey.mockReturnValue(false)
      mockVault.waitForKeyVersion.mockResolvedValue(true)
      const onKeyVersionMissing = vi.fn()
      decodeLegacyItem.mockImplementation(async (_item: unknown, context: any) => {
        expect(await context.ensureKey('2')).toBe(true)
        return { type: 'person' }
      })
      const withKeyHandler = new ManifestHydrator({
        accountId: 'acc-test',
        apiClient: mockApiClient,
        docStore: mockDocStore,
        indexManager: mockIndexManager,
        itemSyncState: mockItemSyncState,
        snapshotSchedule: mockSnapshotSchedule,
        keys,
        storeItems: storeItemsSpy,
        applyServerDeletes: applyServerDeletesSpy,
        session: { isShutdown: false },
        onKeyVersionMissing,
        decodeLegacyItem,
      })

      const result = await withKeyHandler.hydrateRemoteItem(legacyRow as any, new Set())

      expect(result.status).toBe('success')
      expect(onKeyVersionMissing).toHaveBeenCalledWith('2')
      expect(mockVault.waitForKeyVersion).toHaveBeenCalledWith('2', expect.any(Number))
    })

    it('reports a decryption failure when the hook cannot decode the row', async () => {
      decodeLegacyItem.mockResolvedValue(null)
      const result = await createHydrator().hydrateRemoteItem(legacyRow as any, new Set())
      expect(result.status).toBe('decryption_failure')
    })

    it('reports a decryption failure when the hook throws', async () => {
      decodeLegacyItem.mockRejectedValue(new Error('bad cipher'))
      const result = await createHydrator().hydrateRemoteItem(legacyRow as any, new Set())
      expect(result.status).toBe('decryption_failure')
    })

    it('reports that migration is required without a hook', async () => {
      const result = await hydrator.hydrateRemoteItem(legacyRow as any, new Set())
      expect(result).toEqual({ status: 'migration_required', itemId: 'item-legacy' })
    })

    it('skips legacy rows without a hook rather than quarantining them, and reports it once', async () => {
      const onMigrationRequired = vi.fn()
      const withoutHook = new ManifestHydrator({
        accountId: 'acc-test',
        apiClient: mockApiClient,
        docStore: mockDocStore,
        indexManager: mockIndexManager,
        itemSyncState: mockItemSyncState,
        snapshotSchedule: mockSnapshotSchedule,
        keys,
        storeItems: storeItemsSpy,
        applyServerDeletes: applyServerDeletesSpy,
        session: { isShutdown: false },
        onDecryptionFailure: onDecryptionFailureSpy,
        onMigrationRequired,
      })
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
        items: [legacyRow, { ...legacyRow, item: 'item-legacy-2' }],
      })

      const result = await fetchAll(withoutHook, ['item-legacy', 'item-legacy-2'])

      expect(result).toEqual({ 'item-legacy': 'unmerged', 'item-legacy-2': 'unmerged' })
      expect(onMigrationRequired).toHaveBeenCalledTimes(1)
      expect(onDecryptionFailureSpy).not.toHaveBeenCalled()
      expect(storeItemsSpy).not.toHaveBeenCalled()
    })

    it('never falls back to the legacy payload when the snapshot fails to decrypt', async () => {
      mockDecryptBytes.mockResolvedValue(null)

      const result = await createHydrator().hydrateRemoteItem(
        { ...legacyRow, snapshot: { iv: 'iv-bad', cipher: 'c-bad' } } as any,
        new Set(),
      )

      expect(result.status).toBe('decryption_failure')
      expect(decodeLegacyItem).not.toHaveBeenCalled()
    })

    it('does not resurrect a locally deleted item, and marks it dirty', async () => {
      const result = await createHydrator().hydrateRemoteItem(
        { ...legacyRow, version: 4 } as any,
        new Set(),
        new Set(['item-legacy' as ItemId]),
      )

      expect(result).toEqual({ status: 'success', itemId: 'item-legacy', merged: { itemId: 'item-legacy', version: 4 } })
      expect(mockIndexManager.removeItemIds).toHaveBeenCalledWith(['item-legacy'])
      expect(mockSnapshotSchedule.markItemDirty).toHaveBeenCalledWith('item-legacy', expect.any(Number))
    })
  })

  describe('merging what it fetches', () => {
    it('fetches in batches, hydrates items, and persists results', async () => {
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-1',
            metadata: { deleted: true },
          },
        ],
      })

      const result = await fetchAll(hydrator, ['item-1'])

      expect(new Set(Object.values(result))).toEqual(new Set(['merged']))
      expect(applyServerDeletesSpy).toHaveBeenCalledWith(['item-1'])
      expect(mockItemSyncState.recordMerged).toHaveBeenCalledWith([{ itemId: 'item-1', version: 1 }])
    })

    describe('items that can\'t be stored', () => {
      const legacyRow = (item: string) => ({ item, version: 4, cipher: 'c', metadata: { iv: 'iv', kver: '2' } })

      it.each(['a delete', 'a legacy item'])('leaves %s unmerged, to be fetched again', async kind => {
        const isDelete = kind === 'a delete'
        const row = (item: string) => (isDelete ? { item, version: 4, metadata: { deleted: true } } : legacyRow(item))
        mockApiClient.fetchSnapshotsByIds.mockResolvedValue({ items: [row('item-ok'), row('item-stuck')] })
        ;(isDelete ? applyServerDeletesSpy : storeItemsSpy).mockResolvedValue(['item-stuck'])
        const onRepeatedHydrationError = vi.fn()
        const storing = new ManifestHydrator({
          ...hydrator['deps'],
          decodeLegacyItem: async () => ({ type: 'person' }),
          onRepeatedHydrationError,
        })
        const itemIds = ['item-ok', 'item-stuck']

        const result = await fetchAll(storing, itemIds)

        expect(result).toEqual({ 'item-ok': 'merged', 'item-stuck': 'unmerged' })
        expect(mockItemSyncState.recordMerged).toHaveBeenCalledWith([{ itemId: 'item-ok', version: 4 }])
        expect(onItemsSettledSpy).toHaveBeenCalledWith(['item-ok'])

        // Like any other error, so that it can't keep every sync from completing
        for (let attempt = 1; attempt < REPEATED_ERROR_LIMIT; attempt += 1) {
          expect(onRepeatedHydrationError).not.toHaveBeenCalled()
          await fetchAll(storing, itemIds)
        }
        expect(onRepeatedHydrationError).toHaveBeenCalledWith('item-stuck', expect.any(Error), 4)
      })
    })

    describe('storing hydrated docs (rule 1)', () => {
      const itemIds = ['item-new', 'item-known']

      beforeEach(() => {
        mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
          items: [
            { item: 'item-new', snapshot: { iv: 'iv', cipher: 'c' } },
            { item: 'item-known', snapshot: { iv: 'iv', cipher: 'c' } },
          ],
        })
        mockDecryptBytes.mockResolvedValue(new Uint8Array([1]))
        mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({ hasLocalChanges: false })
      })

      it('stores every doc the batch changed before listing them or recording their versions', async () => {
        const order: string[] = []
        mockDocStore.flushToStorage.mockImplementation(async () => { order.push('flush') })
        mockIndexManager.addItemIds.mockImplementation(async () => { order.push('index') })
        mockItemSyncState.recordMerged.mockImplementation(async () => { order.push('versions') })

        const result = await fetchAll(hydrator, itemIds)

        expect(result).toEqual({ 'item-new': 'merged', 'item-known': 'merged' })
        expect(onItemsSettledSpy).toHaveBeenCalledWith(['item-new', 'item-known'])
        expect(mockIndexManager.addItemIds).toHaveBeenCalledWith(['item-new', 'item-known'])
        expect(mockDocStore.flushToStorage).toHaveBeenCalledWith(['item-new', 'item-known'])
        expect(order).toEqual(['flush', 'index', 'versions'])
      })

      it('stores a doc that a snapshot deletes before the index tombstones it', async () => {
        mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({ hasLocalChanges: false, isDeleted: true })

        await fetchAll(hydrator, itemIds)

        expect(mockIndexManager.removeItemIds).toHaveBeenCalledExactlyOnceWith(['item-new', 'item-known'])
        expect(mockIndexManager.addItemIds).not.toHaveBeenCalled()
        expect(mockDocStore.flushToStorage.mock.invocationCallOrder[0])
          .toBeLessThan(mockIndexManager.removeItemIds.mock.invocationCallOrder[0])
      })

      it('leaves the index alone when a doc that a snapshot deletes can\'t be stored', async () => {
        mockDocStore.flushToStorage.mockRejectedValue(new Error('QuotaExceededError'))
        mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({ hasLocalChanges: false, isDeleted: true })

        await fetchAll(hydrator, itemIds)

        expect(mockIndexManager.removeItemIds).not.toHaveBeenCalled()
      })

      it('fails without recording versions when the items\' quarantines can\'t be cleared, so they are fetched again', async () => {
        onItemsSettledSpy.mockRejectedValueOnce(new Error('store failed'))

        await expect(fetchAll(hydrator, itemIds)).rejects.toThrow('store failed')

        expect(mockIndexManager.addItemIds).toHaveBeenCalledWith(['item-new', 'item-known'])
        expect(mockItemSyncState.recordMerged).not.toHaveBeenCalled()
      })

      it('stores the other items before failing for a quarantine it can\'t record', async () => {
        mockDecryptBytes.mockRejectedValueOnce(new Error('bad tag'))
        onDecryptionFailureSpy.mockRejectedValueOnce(new Error('store failed'))

        await expect(fetchAll(hydrator, itemIds)).rejects.toThrow('store failed')

        expect(onDecryptionFailureSpy).toHaveBeenCalledTimes(1)
        expect(mockIndexManager.addItemIds).toHaveBeenCalledTimes(1)
        expect(mockItemSyncState.recordMerged).toHaveBeenCalledTimes(1)
      })

      it('records the snapshots\' heads and the docs that hold them, in one call', async () => {
        const doc = { title: 'merged' }
        mockDocStore.readLoadedDoc.mockReturnValue(doc)
        mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({ hasLocalChanges: false, incomingHeads: ['head-1'] })

        await fetchAll(hydrator, itemIds)

        expect(mockItemSyncState.recordMerged.mock.calls).toEqual([[[
          { itemId: 'item-new', version: 1, heads: ['head-1'], doc },
          { itemId: 'item-known', version: 1, heads: ['head-1'], doc },
        ]]])
        expect(mockDocStore.flushToStorage.mock.invocationCallOrder[0])
          .toBeLessThan(mockItemSyncState.recordMerged.mock.invocationCallOrder[0])
      })

      it('records nothing, and fails the sync, when the docs can\'t be stored', async () => {
        mockDocStore.flushToStorage.mockRejectedValue(new Error('QuotaExceededError'))
        mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({ hasLocalChanges: false, incomingHeads: ['head-1'] })

        const result = await fetchAll(hydrator, itemIds)

        expect(result).toEqual({ 'item-new': 'unmerged', 'item-known': 'unmerged' })
        expect(onItemsSettledSpy).not.toHaveBeenCalled()
        expect(mockIndexManager.addItemIds).not.toHaveBeenCalled()
        expect(mockItemSyncState.recordMerged).not.toHaveBeenCalled()
      })
    })

    it('reports decryption failure to onDecryptionFailure', async () => {
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-bad',
            version: 4,
            snapshot: { iv: 'bad-iv', cipher: 'bad-cipher' },
          },
        ],
      })
      mockDecryptBytes.mockResolvedValue(null)

      const result = await fetchAll(hydrator, ['item-bad'])

      expect(result).toEqual({ 'item-bad': 'quarantined' })
      expect(onDecryptionFailureSpy).toHaveBeenCalledWith('item-bad', expect.any(Error), 4)
      expect(onItemsSettledSpy).not.toHaveBeenCalled()
    })

    it('retries an item whose key version is missing at the next sync instead of quarantining it', async () => {
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
        items: [
          {
            item: 'item-new-key',
            snapshot: { iv: 'iv', cipher: 'cipher', kver: '2' },
          },
        ],
      })
      mockDecryptBytes.mockRejectedValue(new MissingKeyError('2'))

      const result = await fetchAll(hydrator, ['item-new-key'])

      expect(result).toEqual({ 'item-new-key': 'unmerged' })
      expect(onDecryptionFailureSpy).not.toHaveBeenCalled()
      expect(mockItemSyncState.recordMerged).not.toHaveBeenCalled()
    })

    describe('an item that keeps failing with an error', () => {
      const itemIds = ['item-err']
      let onRepeatedHydrationError: any

      beforeEach(() => {
        onRepeatedHydrationError = vi.fn()
        hydrator = new ManifestHydrator({
          accountId: 'acc-test',
          apiClient: mockApiClient,
          docStore: mockDocStore,
          indexManager: mockIndexManager,
          itemSyncState: mockItemSyncState,
          snapshotSchedule: mockSnapshotSchedule,
          keys,
          storeItems: storeItemsSpy,
          applyServerDeletes: applyServerDeletesSpy,
          session: { isShutdown: false },
          onRepeatedHydrationError,
        })
        mockApiClient.fetchSnapshotsByIds.mockResolvedValue({
          items: [{ item: 'item-err', version: 7, snapshot: { iv: 'iv', cipher: 'cipher' } }],
        })
        mockDecryptBytes.mockResolvedValue(new Uint8Array([1]))
      })

      it('is quarantined with its version once it has failed at several syncs in a row', async () => {
        mockDocStore.hydrateAutomergeDocumentBinary.mockRejectedValue(new Error('corrupt doc'))

        for (let attempt = 1; attempt < REPEATED_ERROR_LIMIT; attempt += 1) {
          await fetchAll(hydrator, itemIds)
        }
        expect(onRepeatedHydrationError).not.toHaveBeenCalled()

        const result = await fetchAll(hydrator, itemIds)

        expect(result).toEqual({ 'item-err': 'quarantined' })
        expect(onRepeatedHydrationError).toHaveBeenCalledWith('item-err', expect.any(Error), 7)
      })

      it('is reported again at the next failure if its quarantine can\'t be recorded', async () => {
        mockDocStore.hydrateAutomergeDocumentBinary.mockRejectedValue(new Error('corrupt doc'))
        onRepeatedHydrationError.mockRejectedValueOnce(new Error('store failed'))
        for (let attempt = 1; attempt < REPEATED_ERROR_LIMIT; attempt += 1) {
          await fetchAll(hydrator, itemIds)
        }

        await expect(fetchAll(hydrator, itemIds)).rejects.toThrow('store failed')
        await fetchAll(hydrator, itemIds)

        expect(onRepeatedHydrationError).toHaveBeenCalledTimes(2)
      })

      it('starts counting again after it hydrates', async () => {
        mockDocStore.hydrateAutomergeDocumentBinary
          .mockRejectedValueOnce(new Error('corrupt doc'))
          .mockRejectedValueOnce(new Error('corrupt doc'))
          .mockResolvedValueOnce({ hasLocalChanges: false })
          .mockRejectedValue(new Error('corrupt doc'))

        for (let attempt = 0; attempt < REPEATED_ERROR_LIMIT + 1; attempt += 1) {
          await fetchAll(hydrator, itemIds)
        }

        expect(onRepeatedHydrationError).not.toHaveBeenCalled()
      })
    })

    describe('items over the server\'s response limit', () => {
      const ids = ['item-1', 'item-2', 'item-3'] as ItemId[]
      const tombstone = (item: string) => ({ item, metadata: { deleted: true } })

      it('asks again for the items the server deferred', async () => {
        mockApiClient.fetchSnapshotsByIds
          .mockResolvedValueOnce({ items: [tombstone('item-1')], deferred: ['item-2', 'item-3'] })
          .mockResolvedValueOnce({ items: [tombstone('item-2'), tombstone('item-3')], deferred: [] })

        const result = await fetchAll(hydrator, ids)

        expect(new Set(Object.values(result))).toEqual(new Set(['merged']))
        expect(mockApiClient.fetchSnapshotsByIds.mock.calls.map(([input]: any) => input.itemIds)).toEqual([
          ids,
          ['item-2', 'item-3'],
        ])
        expect(applyServerDeletesSpy.mock.calls).toEqual([[['item-1']], [['item-2', 'item-3']]])
      })

      it('fails the sync rather than asking forever when the server defers everything', async () => {
        mockApiClient.fetchSnapshotsByIds.mockResolvedValue({ items: [], deferred: ids })

        const result = await fetchAll(hydrator, ids)

        expect(result).toEqual({ 'item-1': 'unmerged', 'item-2': 'unmerged', 'item-3': 'unmerged' })
        expect(mockApiClient.fetchSnapshotsByIds).toHaveBeenCalledTimes(1)
      })
    })

    describe('a snapshot request that fails', () => {
      const itemIds = ['item-err']

      it.each([
        ['a network error', new TypeError('Failed to fetch')],
        ['a 5xx', { message: 'boom', data: { httpStatus: 500, code: 'INTERNAL_SERVER_ERROR' } }],
        ['a 503', { message: 'unavailable', data: { httpStatus: 503 } }],
        ['a rejected session', { message: 'UNAUTHORIZED', data: { httpStatus: 401, code: 'UNAUTHORIZED' } }],
        ['an outdated build', { message: 'CLIENT_OUTDATED', data: { code: 'PRECONDITION_FAILED', httpStatus: 412 } }],
      ])('throws on %s, so the poll fails and backs off (rule 4)', async (_, error) => {
        mockApiClient.fetchSnapshotsByIds.mockRejectedValue(error)

        await expect(fetchAll(hydrator, itemIds)).rejects.toBe(error)
      })

      it('stops at the first batch that fails as a whole', async () => {
        const ids = Array.from({ length: SYNC_BATCH_SIZES.hydrationFetch + 1 }, (_, i) => `item-${i}` as ItemId)
        mockApiClient.fetchSnapshotsByIds.mockRejectedValue(new TypeError('Failed to fetch'))

        await expect(fetchAll(hydrator, ids)).rejects.toThrow()
        expect(mockApiClient.fetchSnapshotsByIds).toHaveBeenCalledTimes(1)
      })

      describe('after an earlier batch', () => {
        const SIZE = SYNC_BATCH_SIZES.hydrationFetch
        const ids = Array.from({ length: SIZE + 1 }, (_, i) => `item-${i}`)
        const row = (item: string) => ({ item, version: 1, snapshot: { iv: 'iv', cipher: item } })

        beforeEach(() => {
          mockDecryptBytes.mockImplementation(async ({ cipher }: any) => (
            cipher === 'item-0' ? null : new Uint8Array([1])
          ))
          mockDocStore.hydrateAutomergeDocumentBinary.mockResolvedValue({ hasLocalChanges: false })
          mockApiClient.fetchSnapshotsByIds
            .mockResolvedValueOnce({ items: ids.slice(0, SIZE).map(row) })
            .mockRejectedValue(new TypeError('Failed to fetch'))
        })

        it('keeps what that one merged, and the quarantines it needed', async () => {
          const fetched: Array<Map<ItemId, FetchOutcome>> = []
          await expect((async () => {
            for await (const outcomes of hydrator.fetchSnapshots(ids as ItemId[])) fetched.push(outcomes)
          })()).rejects.toThrow('Failed to fetch')

          expect(fetched).toHaveLength(1)
          expect(fetched[0].get('item-0' as ItemId)).toBe('quarantined')
          expect(fetched[0].get('item-1' as ItemId)).toBe('merged')
          expect(onDecryptionFailureSpy).toHaveBeenCalledExactlyOnceWith('item-0', expect.any(Error), 1)
          expect(mockIndexManager.addItemIds).toHaveBeenCalledExactlyOnceWith(ids.slice(1, SIZE))
          expect(mockItemSyncState.recordMerged.mock.calls[0][0]).toHaveLength(SIZE - 1)
        })

        it('stores it before asking for the next', async () => {
          await expect(fetchAll(hydrator, ids)).rejects.toThrow('Failed to fetch')

          expect(mockItemSyncState.recordMerged.mock.invocationCallOrder[0])
            .toBeLessThan(mockApiClient.fetchSnapshotsByIds.mock.invocationCallOrder[1])
        })
      })

      it('fetches the later batches before failing for a quarantine it can\'t record, which it leaves out', async () => {
        const ids = Array.from({ length: SYNC_BATCH_SIZES.hydrationFetch + 1 }, (_, i) => `item-${i}`)
        mockApiClient.fetchSnapshotsByIds.mockImplementation(async ({ itemIds }: any) => ({
          items: itemIds.map((item: string) => ({ item, version: 1, snapshot: { iv: 'iv', cipher: item } })),
        }))
        mockDecryptBytes.mockResolvedValue(null)
        onDecryptionFailureSpy.mockRejectedValueOnce(new Error('store failed'))

        const outcomes = new Map<string, FetchOutcome>()
        await expect((async () => {
          for await (const batch of hydrator.fetchSnapshots(ids as ItemId[])) {
            for (const [itemId, outcome] of batch) outcomes.set(itemId, outcome)
          }
        })()).rejects.toThrow('store failed')

        expect(outcomes.has('item-0')).toBe(false)
        expect(outcomes.size).toBe(ids.length - 1)
        expect(onDecryptionFailureSpy).toHaveBeenCalledTimes(ids.length)
      })

      it('counts any other error against the batch and goes on', async () => {
        mockApiClient.fetchSnapshotsByIds.mockRejectedValue({ message: 'bad input', data: { httpStatus: 400, code: 'BAD_REQUEST' } })

        const result = await fetchAll(hydrator, itemIds)

        expect(result).toEqual({ 'item-err': 'unmerged' })
        expect(mockIndexManager.addItemIds).not.toHaveBeenCalled()
      })
    })

    it('limits concurrent hydration tasks (M-18)', async () => {
      const items = Array.from({ length: SYNC_BATCH_SIZES.hydrationConcurrency * 2 }, (_, i) => ({
        item: `item-${i}`,
        metadata: { deleted: true },
      }))
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({ items })

      let activeCount = 0
      let peakConcurrency = 0
      const originalHydrate = hydrator.hydrateRemoteItem.bind(hydrator)
      vi.spyOn(hydrator, 'hydrateRemoteItem').mockImplementation(async (...args) => {
        activeCount += 1
        peakConcurrency = Math.max(peakConcurrency, activeCount)
        await new Promise(resolve => setTimeout(resolve, 15))
        activeCount -= 1
        return originalHydrate(...args)
      })

      const missingIds = items.map(entry => entry.item as ItemId)

      const result = await fetchAll(hydrator, missingIds)

      expect(new Set(Object.values(result))).toEqual(new Set(['merged']))
      expect(peakConcurrency).toBe(SYNC_BATCH_SIZES.hydrationConcurrency)
      expect(applyServerDeletesSpy).toHaveBeenCalled()
    })

    it('aborts immediately and throws when AbortSignal is aborted during concurrent hydration', async () => {
      const items = Array.from({ length: 8 }, (_, i) => ({
        item: `item-${i}`,
        metadata: { deleted: true },
      }))
      mockApiClient.fetchSnapshotsByIds.mockResolvedValue({ items })

      const controller = new AbortController()
      let executedCount = 0

      vi.spyOn(hydrator, 'hydrateRemoteItem').mockImplementation(async () => {
        executedCount += 1
        if (executedCount === 2) {
          controller.abort()
        }
        await new Promise(resolve => setTimeout(resolve, 20))
        return { status: 'success', itemId: 'item-0' as ItemId, merged: { itemId: 'item-0' as ItemId, version: 1 } }
      })

      await expect(
        fetchAll(hydrator, items.map(entry => entry.item), controller.signal),
      ).rejects.toThrow()
    })
  })
})
