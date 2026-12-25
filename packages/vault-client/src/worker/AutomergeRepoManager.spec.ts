import { AutomergeRepoManager } from './AutomergeRepoManager'
import { VaultIndexedDBStorageAdapter } from './VaultIndexedDBStorageAdapter'
import * as storageManager from '../utils/storageManager'
import { spyOnExports } from '../../test/moduleMocks'
import { docIdOf, largeDocBinary } from './__test__/docStorageHarness'
import * as vaultIndexedDBStorageAdapter from './VaultIndexedDBStorageAdapter'

beforeEach(() => {
  spyOnExports(vaultIndexedDBStorageAdapter, {
    VaultIndexedDBStorageAdapter: class MockIndexedDBAdapter {
      save = vi.fn().mockResolvedValue(undefined)
      load = vi.fn().mockResolvedValue(undefined)
      remove = vi.fn().mockResolvedValue(undefined)
      loadRange = vi.fn().mockResolvedValue([])
      removeRange = vi.fn().mockResolvedValue(undefined)
      clear = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
      has = vi.fn().mockResolvedValue(false)
    },
  })
})

describe('AutomergeRepoManager', () => {
  let manager: AutomergeRepoManager
  let storage: VaultIndexedDBStorageAdapter

  beforeEach(() => {
    vi.clearAllMocks()
    storage = new VaultIndexedDBStorageAdapter('test-db')
    manager = new AutomergeRepoManager('account-1', storage)
  })

  it('keeps docs in the quota-handling storage', async () => {
    const save = vi.spyOn(manager.storage, 'save')
    manager.repo.import(largeDocBinary(), { docId: docIdOf('item-1') })
    await manager.repo.flush()
    expect(save).toHaveBeenCalledExactlyOnceWith([docIdOf('item-1'), 'snapshot', expect.any(String)], expect.any(Uint8Array))
  })

  it('delegates save through runStorageOperation and rethrows a quota failure', async () => {
    const runStorageSpy = vi.spyOn(storageManager, 'runStorageOperation')
    const quotaError = new DOMException('Quota exceeded', 'QuotaExceededError')

    // Simulate underlying adapter throwing QuotaExceededError
    vi.spyOn(storage, 'save').mockRejectedValueOnce(quotaError)

    await expect(
      manager.storage.save(['doc-1'], new Uint8Array([1, 2, 3]))
    ).rejects.toThrow('Quota exceeded')

    expect(runStorageSpy).toHaveBeenCalled()
  })

  it('awaits indexedDbAdapter.close() during manager.close()', async () => {
    const adapterCloseSpy = vi.spyOn(storage, 'close')

    await manager.close()
    expect(adapterCloseSpy).toHaveBeenCalledTimes(1)
  })

  it('delegates has through runStorageOperation', async () => {
    const runStorageSpy = vi.spyOn(storageManager, 'runStorageOperation')

    vi.spyOn(storage, 'has').mockResolvedValueOnce(true)

    const result = await manager.storage.has(['doc-1'])
    expect(result).toBe(true)
    expect(runStorageSpy).toHaveBeenCalled()
  })

  it('stores the docs before it closes the adapter, and clears nothing', async () => {
    const callOrder: string[] = []
    vi.spyOn(storage, 'save').mockImplementation(async () => { callOrder.push('save') })
    vi.spyOn(storage, 'close').mockImplementation(async () => { callOrder.push('close') })
    manager.repo.import(largeDocBinary(), { docId: docIdOf('item-1') })

    await manager.close()

    expect(callOrder).toEqual(['save', 'close'])
    expect(storage.removeRange).not.toHaveBeenCalled()
  })

  it('closes the adapter when the docs can not be stored', async () => {
    vi.spyOn(storage, 'save').mockRejectedValue(new Error('disk full'))
    const adapterCloseSpy = vi.spyOn(storage, 'close')
    manager.repo.import(largeDocBinary(), { docId: docIdOf('item-1') })

    await manager.close()

    expect(adapterCloseSpy).toHaveBeenCalledTimes(1)
  })

  it('drops saves that arrive after the docs shut down, instead of writing to the closed database', async () => {
    const save = vi.spyOn(storage, 'save').mockRejectedValue(new Error('Database is closed'))

    await manager.close()

    await expect(manager.storage.save(['doc-1'], new Uint8Array([1]))).resolves.toBeUndefined()
    expect(save).not.toHaveBeenCalled()
  })

  it('closes the adapter when clearLocalData is omitted', async () => {
    const adapterCloseSpy = vi.spyOn(storage, 'close').mockResolvedValue(undefined)

    await manager.close()

    expect(adapterCloseSpy).toHaveBeenCalledTimes(1)
  })

  it('closes only once', async () => {
    const adapterCloseSpy = vi.spyOn(storage, 'close')

    await manager.close()
    await manager.close()

    expect(adapterCloseSpy).toHaveBeenCalledTimes(1)
  })
})
