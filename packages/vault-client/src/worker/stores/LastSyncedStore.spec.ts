import { IDBFactory } from 'fake-indexeddb'
import { createSyncMetadataStore, SYNC_METADATA_KEYS } from '../../shared/syncMetadataStorage'
import type { KeyValueStore } from '../../utils/KeyValueStore'
import { LastSyncedStore } from './LastSyncedStore'

describe('LastSyncedStore', () => {
  let syncMetadata: KeyValueStore
  let store: LastSyncedStore

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    syncMetadata = createSyncMetadataStore('account-1')
    store = new LastSyncedStore(syncMetadata)
  })

  it('loads null before anything is saved', async () => {
    expect(await store.load()).toBeNull()
  })

  it('saves and loads the timestamp', async () => {
    await store.save(12345)
    expect(await store.load()).toBe(12345)
  })

  it('treats a stored value that is not a number as missing', async () => {
    await syncMetadata.write({ put: { [SYNC_METADATA_KEYS.LAST_SYNCED_AT]: 'yesterday' } })
    expect(await store.load()).toBeNull()
  })
})
