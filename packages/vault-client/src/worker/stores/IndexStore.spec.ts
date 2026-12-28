import { IDBFactory } from 'fake-indexeddb'
import { IndexStore } from './IndexStore'
import { createSyncMetadataStore, SYNC_METADATA_KEYS } from '../../shared/syncMetadataStorage'
import type { KeyValueStore } from '../../utils/KeyValueStore'
import type { AutomergeIndexDocument } from '../docStore/AutomergeDocStore'
import { createTestLocalCipher } from '../__test__/testUtils'
import { LocalDataUnreadableError } from '../localEncryption/LocalCipher'

const { INDEX_DOC, INDEX_DOC_SEALED } = SYNC_METADATA_KEYS

describe('IndexStore', () => {
  const accountId = 'account-1'
  const doc = {
    accountId,
    itemIds: ['item-1'],
    tombstoneIds: ['item-0'],
    metadata: { sortCriteria: ['name'] },
  } as unknown as AutomergeIndexDocument
  let syncMetadata: KeyValueStore
  let store: IndexStore

  async function createSealedStore(): Promise<IndexStore> {
    return new IndexStore(syncMetadata, { cipher: await createTestLocalCipher(accountId) })
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    syncMetadata = createSyncMetadataStore(accountId)
    store = new IndexStore(syncMetadata)
  })

  it('saves and loads the index, leaving other keys alone', async () => {
    await syncMetadata.write({ put: { [SYNC_METADATA_KEYS.LOG_CURSOR]: 1 } })
    expect(await store.getIndex()).toBeNull()

    await store.saveIndex(doc)

    expect(await store.getIndex()).toEqual(doc)
    expect(await syncMetadata.entries()).toEqual([[INDEX_DOC, doc], [SYNC_METADATA_KEYS.LOG_CURSOR, 1]])
  })

  it('throws when the index cannot be read, rather than reporting no index', async () => {
    await store.saveIndex(doc)
    await syncMetadata.close()

    await expect(store.getIndex()).rejects.toThrow('closed')
    await expect(store.hasIndex()).rejects.toThrow('closed')
  })

  describe('sealed', () => {
    it('stores the index sealed under its own key', async () => {
      const sealedStore = await createSealedStore()

      await sealedStore.saveIndex(doc)

      expect(await sealedStore.getIndex()).toEqual(doc)
      expect(await syncMetadata.get(INDEX_DOC)).toBeUndefined()
      const sealed = await syncMetadata.get<{ v: number, ct: Uint8Array }>(INDEX_DOC_SEALED)
      expect(sealed!.v).toBe(1)
      expect(new TextDecoder().decode(sealed!.ct)).not.toContain('item-1')
    })

    it('ignores the plaintext index', async () => {
      await store.saveIndex(doc)

      expect(await (await createSealedStore()).getIndex()).toBeNull()
    })

    it('throws when the sealed index cannot be opened, rather than reporting no index', async () => {
      await (await createSealedStore()).saveIndex(doc)
      const otherKey = await createSealedStore()

      await expect(otherKey.getIndex()).rejects.toBeInstanceOf(LocalDataUnreadableError)
    })

    it('reports an index in either layout without decrypting it', async () => {
      expect(await store.hasIndex()).toBe(false)

      await (await createSealedStore()).saveIndex(doc)
      expect(await store.hasIndex()).toBe(true)

      await syncMetadata.write({ delete: [INDEX_DOC_SEALED] })
      expect(await store.hasIndex()).toBe(false)
      await store.saveIndex(doc)
      expect(await store.hasIndex()).toBe(true)
    })
  })
})
