import { IDBFactory } from 'fake-indexeddb'
import { createSyncMetadataStore } from '../../shared/syncMetadataStorage'
import type { AutomergeDocStore } from './AutomergeDocStore'
import { createTestDocStore } from '../__test__/testUtils'
import { exportAllBinaries, restoreFromBinaries } from './backup'
import { AutomergeIndexManager } from './AutomergeIndexManager'
import { IndexStore } from '../stores/IndexStore'
import { ACCOUNT_INDEX_DOCUMENT_ID, type BackupDocId } from '../utils/automerge'
import type { VaultDoc } from '../../shared/types'
import type { ItemId } from '@vault/shared'

describe('backup operations', () => {
  const accountId = 'test-account-id-backup'
  let docStore: AutomergeDocStore
  let indexManager: AutomergeIndexManager
  let indexStore: IndexStore
  const markPending = vi.fn<(itemId: ItemId) => Promise<void>>()

  /** An index store on a device with nothing on it */
  function createIndexStore(): IndexStore {
    vi.stubGlobal('indexedDB', new IDBFactory())
    return new IndexStore(createSyncMetadataStore(accountId))
  }

  function createIndexManager(): AutomergeIndexManager {
    return new AutomergeIndexManager({ accountId, indexStore, onIndexUpdated: vi.fn(), onMetadataUpdated: vi.fn() })
  }

  beforeEach(async () => {
    markPending.mockReset()
    indexStore = createIndexStore()
    docStore = createTestDocStore()
    indexManager = createIndexManager()

    await indexManager.ensureIndexDocument()
  })

  it('should export all binaries and restore them successfully', async () => {
    const item: VaultDoc = {
      id: 'test-item-backup' as ItemId,
      type: 'person',
      name: 'Backup Prayer',
      description: 'A test prayer item for backup',
      created: Date.now(),
      archived: false,
      prayerFrequency: 'none',
      notes: [],
      prayedFor: [],
    }

    // Create item
    await docStore.changeDocument(
      item.id,
      doc => {
        for (const [key, value] of Object.entries(item)) {
          doc[key] = value
        }
      },
      { createIfMissing: true }
    )
    await indexManager.addItemIds([item.id])

    // Update metadata before backup
    await indexManager.updateMetadata({ prayerGoal: 42 })

    // Export binaries
    const exported = await exportAllBinaries(docStore, indexManager)
    expect(Object.keys(exported.documents)).toContain(item.id)
    expect(Object.keys(exported.documents)).toContain(ACCOUNT_INDEX_DOCUMENT_ID)
    expect(exported.skipped).toEqual([])

    // Restore on a device without the item
    docStore = createTestDocStore()
    indexStore = createIndexStore()
    indexManager = createIndexManager()
    await indexManager.ensureIndexDocument()

    const retrievedBefore = await docStore.getAutomergeItem(item.id)
    expect(retrievedBefore).toBeNull()

    const metadataBefore = await indexManager.getMetadata()
    expect(metadataBefore.prayerGoal).toBeUndefined()

    // Restore from binaries
    const { restored } = await restoreFromBinaries(docStore, exported.documents, indexManager, markPending)
    expect(restored).toContain(item.id)

    // Verify item restored
    const retrievedAfter = await docStore.getAutomergeItem(item.id)
    expect(retrievedAfter).toEqual(item)

    const itemIds = await indexManager.listItemIds()
    expect(itemIds).toContain(item.id)

    // Verify metadata restored
    const metadataAfter = await indexManager.getMetadata()
    expect(metadataAfter.prayerGoal).toBe(42)
  })

  it('keeps items created after the backup when restoring it', async () => {
    const backedUp = 'test-item-in-backup' as ItemId
    const newer = 'test-item-after-backup' as ItemId
    const createItem = async (id: ItemId) => {
      await docStore.changeDocument(id, doc => {
        doc.id = id
        doc.name = id
      }, { createIfMissing: true })
      await indexManager.addItemIds([id])
    }

    await createItem(backedUp)
    const exported = await exportAllBinaries(docStore, indexManager)
    await createItem(newer)

    await restoreFromBinaries(docStore, exported.documents, indexManager, markPending)

    const itemIds = await indexManager.listItemIds()
    expect(itemIds).toContain(backedUp)
    expect(itemIds).toContain(newer)
  })

  it('leaves an item deleted since the backup deleted when restoring it', async () => {
    const id = 'test-item-deleted-later' as ItemId
    await docStore.changeDocument(id, doc => {
      doc.id = id
      doc.name = 'Deleted later'
    }, { createIfMissing: true })
    await indexManager.addItemIds([id])
    const exported = await exportAllBinaries(docStore, indexManager)

    await docStore.changeDocument(id, doc => {
      doc.deleted = true
    }, { knownToExist: true })
    await indexManager.removeItemIds([id])

    await restoreFromBinaries(docStore, exported.documents, indexManager, markPending)

    expect(await indexManager.listItemIds()).not.toContain(id)
    expect(await indexManager.listTombstoneIds()).toContain(id)
  })

  describe('order and failures', () => {
    const ids = ['test-item-a', 'test-item-b', 'test-item-c'] as ItemId[]
    let documents: Partial<Record<BackupDocId, string>>

    /** Moves to a device with nothing on it */
    async function useNewDevice(): Promise<void> {
      docStore = createTestDocStore()
      indexStore = createIndexStore()
      indexManager = createIndexManager()
      await indexManager.ensureIndexDocument()
    }

    async function createItem(id: ItemId): Promise<void> {
      await docStore.changeDocument(id, doc => { doc.id = id }, { createIfMissing: true })
      await indexManager.addItemIds([id])
    }

    beforeEach(async () => {
      for (const id of ids) await createItem(id)
      documents = (await exportAllBinaries(docStore, indexManager)).documents
      await useNewDevice()
    })

    it('marks each doc pending, then stores it, and writes the index last', async () => {
      const steps: string[] = []
      markPending.mockImplementation(async id => { steps.push(`mark ${id}`) })
      const flush = docStore.flushToStorage.bind(docStore)
      vi.spyOn(docStore, 'flushToStorage').mockImplementation(async itemIds => {
        await flush(itemIds)
        steps.push(`store ${itemIds.join()}`)
      })
      const saveIndex = indexStore.saveIndex.bind(indexStore)
      vi.spyOn(indexStore, 'saveIndex').mockImplementation(async doc => {
        steps.push('index')
        await saveIndex(doc)
      })

      await restoreFromBinaries(docStore, documents, indexManager, markPending)

      expect(steps.slice(0, 6)).toEqual(ids.flatMap(id => [`mark ${id}`, `store ${id}`]))
      expect(new Set(steps.slice(6))).toEqual(new Set(['index']))
    })

    it.each([
      { name: 'can\'t be stored', fail: () => {
        const flush = docStore.flushToStorage.bind(docStore)
        vi.spyOn(docStore, 'flushToStorage').mockImplementation(async itemIds => {
          if (itemIds.includes(ids[1])) throw new Error('The disk is full')
          await flush(itemIds)
        })
      } },
      { name: 'can\'t be marked', fail: () => {
        markPending.mockImplementation(async id => {
          if (id === ids[1]) throw new Error('The disk is full')
        })
      } },
      { name: 'is damaged', fail: () => { documents[ids[1]] = 'AAAA' } },
      { name: 'is empty', fail: () => { documents[ids[1]] = '' } },
    ])('leaves an item out of the index when its doc $name, and restores the rest', async ({ fail }) => {
      fail()
      const result = await restoreFromBinaries(docStore, documents, indexManager, markPending)
      expect(result).toEqual({ restored: [ids[0], ids[2]], failed: [ids[1]], leftOut: [ids[1]] })
      expect(await indexManager.listItemIds()).toEqual([ids[0], ids[2]])
      expect(await indexManager.listTombstoneIds()).toEqual([])
    })

    it('lists an item whose copy in the backup is damaged if its doc is stored here', async () => {
      await docStore.changeDocument(ids[1], doc => { doc.id = ids[1] }, { createIfMissing: true })
      await docStore.flushToStorage([ids[1]])
      documents[ids[1]] = 'AAAA'
      const result = await restoreFromBinaries(docStore, documents, indexManager, markPending)
      expect(result).toMatchObject({ failed: [ids[1]], leftOut: [] })
      expect((await indexManager.listItemIds()).sort()).toEqual(ids)
    })

    it('takes on the backup\'s tombstones, but not over an item that\'s live here', async () => {
      const deletedInBackup = 'test-item-deleted-in-backup' as ItemId
      const liveHere = 'test-item-live-here' as ItemId
      await createItem(deletedInBackup)
      await indexManager.removeItemIds([deletedInBackup, liveHere])
      documents = (await exportAllBinaries(docStore, indexManager)).documents
      await useNewDevice()
      await createItem(liveHere)

      await restoreFromBinaries(docStore, documents, indexManager, markPending)

      expect(await indexManager.listItemIds()).toEqual([liveHere])
      expect(await indexManager.listTombstoneIds()).toEqual([deletedInBackup])
    })

    it('leaves an item deleted if that happens during the restore', async () => {
      markPending.mockImplementation(async id => {
        // Once the first item has been restored
        if (id !== ids[1]) return
        await docStore.changeDocument(ids[0], doc => { doc.deleted = true }, { knownToExist: true })
        await indexManager.removeItemIds([ids[0]])
      })
      await restoreFromBinaries(docStore, documents, indexManager, markPending)
      expect((await indexManager.listItemIds()).sort()).toEqual([ids[1], ids[2]])
      expect(await indexManager.listTombstoneIds()).toEqual([ids[0]])
    })
  })

  it('should track skipped items when documents fail to load', async () => {
    // Add missing item to index
    await indexManager.addItemIds(['missing-item' as ItemId])

    vi.spyOn(docStore, 'findHandle').mockResolvedValue(undefined)

    const exported = await exportAllBinaries(docStore, indexManager)
    expect(exported.skipped).toContain('missing-item')
    expect(exported.documents['missing-item' as BackupDocId]).toBeUndefined()
  })
})
