import type { MockInstance } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { getVaultStorageNames } from '../../shared/storageNames'
import { getAutomergeDBName, getWalDBName } from '../../shared/localDatabaseNames'
import { createSyncMetadataStore, SYNC_METADATA_KEYS } from '../../shared/syncMetadataStorage'
import type { KeyValueStore } from '../../utils/KeyValueStore'
import * as deleteDatabaseModule from '../../utils/deleteDatabase'
import { retireLegacyStores } from './retireLegacyStores'

const ACCOUNT = 'account-1'

describe('retireLegacyStores', () => {
  let syncMetadata: KeyValueStore
  let locks: { held: { name: string }[], pending: { name: string }[] }
  let deleteDatabase: MockInstance<typeof deleteDatabaseModule.deleteDatabase>

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    syncMetadata = createSyncMetadataStore(ACCOUNT)
    deleteDatabase = vi.spyOn(deleteDatabaseModule, 'deleteDatabase').mockResolvedValue(undefined)
    locks = { held: [], pending: [] }
    vi.stubGlobal('navigator', { locks: { query: vi.fn(async () => locks) } })
    await syncMetadata.write({
      put: { [SYNC_METADATA_KEYS.INDEX_DOC]: { itemIds: [] }, [SYNC_METADATA_KEYS.CURSORS]: [] },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function leaderLock(): { name: string } {
    return { name: `${getVaultStorageNames().accountPrefixes.leaderLock}${ACCOUNT}` }
  }

  async function expectRetired(): Promise<void> {
    expect(deleteDatabase).toHaveBeenCalledWith(getAutomergeDBName(ACCOUNT), expect.any(Number))
    expect(deleteDatabase).toHaveBeenCalledWith(getWalDBName(ACCOUNT), expect.any(Number))
    expect(await syncMetadata.get(SYNC_METADATA_KEYS.INDEX_DOC)).toBeUndefined()
    expect(await syncMetadata.get(SYNC_METADATA_KEYS.CURSORS)).toEqual([])
  }

  it('deletes the plaintext stores straight away when nothing else is using the account', async () => {
    const onRetiring = vi.fn()

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata, onRetiring })).toBe(true)

    expect(onRetiring).not.toHaveBeenCalled()
    await expectRetired()
  })

  it('ignores other accounts\' locks', async () => {
    locks.held.push({ name: `${getVaultStorageNames().accountPrefixes.leaderLock}account-2` })

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata })).toBe(true)
  })

  it('asks other tabs to stop, then deletes once they let go', async () => {
    locks.held.push(leaderLock())
    const onRetiring = vi.fn(() => {
      locks.held = []
    })

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata, onRetiring, pollMs: 1 })).toBe(true)

    expect(onRetiring).toHaveBeenCalledTimes(1)
    await expectRetired()
  })

  it.each(['held', 'pending'] as const)('leaves everything for the next start while another tab still has the lock %s', async state => {
    locks[state].push(leaderLock())
    const onRetiring = vi.fn()

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata, onRetiring, waitMs: 5, pollMs: 1 })).toBe(false)

    expect(onRetiring).toHaveBeenCalledTimes(1)
    expect(deleteDatabase).not.toHaveBeenCalled()
    expect(await syncMetadata.get(SYNC_METADATA_KEYS.INDEX_DOC)).toEqual({ itemIds: [] })
  })

  it('also waits for the index lock', async () => {
    locks.held.push({ name: `${getVaultStorageNames().accountPrefixes.indexLock}${ACCOUNT}` })

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata, waitMs: 5, pollMs: 1 })).toBe(false)
  })

  it('keeps the plaintext index when a database deletion is blocked', async () => {
    deleteDatabase.mockRejectedValueOnce(new Error('blocked'))

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata })).toBe(false)

    expect(await syncMetadata.get(SYNC_METADATA_KEYS.INDEX_DOC)).toEqual({ itemIds: [] })
  })

  // The plaintext index is what makes the upgrade retry, so it must outlast the WAL as well
  it('keeps the plaintext index when only the WAL deletion is blocked', async () => {
    deleteDatabase.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('blocked'))

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata })).toBe(false)

    expect(deleteDatabase).toHaveBeenCalledWith(getWalDBName(ACCOUNT), expect.any(Number))
    expect(await syncMetadata.get(SYNC_METADATA_KEYS.INDEX_DOC)).toEqual({ itemIds: [] })
  })

  it('does nothing without Web Locks, since it can\'t tell whether another tab is using the stores', async () => {
    vi.stubGlobal('navigator', {})

    expect(await retireLegacyStores({ accountId: ACCOUNT, syncMetadata })).toBe(false)
    expect(deleteDatabase).not.toHaveBeenCalled()
  })
})
