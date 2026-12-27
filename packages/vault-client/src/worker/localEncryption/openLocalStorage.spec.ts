import type { Mock } from 'vitest'
import { IDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb'
import type { ItemId } from '@vault/shared'
import { Keyring } from '../../keys/Keyring'
import { generateVaultKey } from '../../keys/crypto'
import { VaultIndexedDBStorageAdapter } from '../VaultIndexedDBStorageAdapter'
import { getAutomergeDBName, getSealedAutomergeDBName } from '../../shared/localDatabaseNames'
import { clearAccountStoreInstancesCacheForTesting } from '../../shared/createAccountStore'
import { databaseExists } from '../../utils/databaseExists'
import { IndexStore } from '../stores/IndexStore'
import type { AutomergeIndexDocument } from '../docStore/AutomergeDocStore'
import { readChunk } from '../__test__/docStorageHarness'
import { createMockLocalForagePool, mockLocalForage } from '../__test__/testUtils'
import { LocalKeyUnavailableError } from './LocalCipher'
import { DSK_KEY, openLocalStorage, UPGRADED_AT_KEY, type LocalStorage, type OpenLocalStorageOptions } from './openLocalStorage'
import { LocalEncryptionUpgrade } from './LocalEncryptionUpgrade'
import type { RetireLegacyStoresOptions } from './retireLegacyStores'

const pool = createMockLocalForagePool()

const ACCOUNT = 'account-1'
const DOC = 'doc-1'
const SNAPSHOT = new TextEncoder().encode('Alice snapshot')
const INCREMENTAL = new TextEncoder().encode('Alice change')

/** A keyring whose last version is active. By default it's v2, a random key that may seal local data. */
async function createKeyring(versions: string[] = ['1', '2']): Promise<Keyring> {
  const keyring = new Keyring()
  const keys = new Map<string, CryptoKey>()
  for (const version of versions) keys.set(version, await generateVaultKey())
  keyring.replace(keys, versions[versions.length - 1])
  return keyring
}

describe('openLocalStorage', () => {
  let keys: Keyring
  let opened: LocalStorage[]
  let retire: Mock<(options: RetireLegacyStoresOptions) => Promise<boolean>>

  beforeEach(async () => {
    mockLocalForage(pool.createInstance)
    globalThis.indexedDB = new IDBFactory()
    vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange)
    pool.clear()
    clearAccountStoreInstancesCacheForTesting()
    keys = await createKeyring()
    opened = []
    retire = vi.fn().mockResolvedValue(true)
  })

  afterEach(async () => {
    await Promise.all(opened.map(local => local.storage.close()))
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function open(overrides: Partial<OpenLocalStorageOptions> = {}): Promise<LocalStorage> {
    const local = await openLocalStorage({
      accountId: ACCOUNT,
      keys,
      upgrade: storage => new LocalEncryptionUpgrade({ ...storage, retireLegacyStores: retire }).run(),
      ...overrides,
    })
    opened.push(local)
    return local
  }

  async function seedPlaintextChunks(): Promise<void> {
    const plaintext = new VaultIndexedDBStorageAdapter(getAutomergeDBName(ACCOUNT))
    await plaintext.save([DOC, 'snapshot', 'heads-1'], SNAPSHOT)
    await plaintext.save([DOC, 'incremental', 'change-1'], INCREMENTAL)
    await plaintext.save([DOC, 'sync-state', 'peer-1'], new Uint8Array([7]))
    await plaintext.save(['storage-adapter-id'], new TextEncoder().encode('storage-1'))
    await plaintext.close()
  }

  async function readSealedMeta(key: string): Promise<unknown> {
    const sealed = new VaultIndexedDBStorageAdapter(getSealedAutomergeDBName(ACCOUNT), { version: 1, extraStores: ['meta'] })
    try {
      return await sealed.getMeta(key)
    } finally {
      await sealed.close()
    }
  }

  it('opens the plaintext database without local keys', async () => {
    const local = await open({ keys: undefined })

    expect(local.mode).toBe('plaintext')
    expect(await databaseExists(getSealedAutomergeDBName(ACCOUNT))).toBe(false)
  })

  it('creates a device key for a new device and seals chunks with it', async () => {
    const local = await open()
    await local.storage.save([DOC, 'snapshot', 'heads-1'], SNAPSHOT)

    expect(local).toMatchObject({ mode: 'sealed', retired: true })
    expect(await readSealedMeta(DSK_KEY)).toMatchObject({ kver: '2' })
    expect(await readChunk(local.storage, [DOC, 'snapshot', 'heads-1'])).toEqual(SNAPSHOT)
    expect(retire).not.toHaveBeenCalled()
  })

  it('reuses the stored device key at the next start', async () => {
    const first = await open()
    await first.storage.save([DOC, 'snapshot', 'heads-1'], SNAPSHOT)
    await first.storage.close()

    const second = await open()

    expect(await readChunk(second.storage, [DOC, 'snapshot', 'heads-1'])).toEqual(SNAPSHOT)
  })

  it('ends with one device key when two engines start at once', async () => {
    const [first, second] = await Promise.all([open(), open()])
    await first.storage.save([DOC, 'snapshot', 'heads-1'], SNAPSHOT)

    expect(await readChunk(second.storage, [DOC, 'snapshot', 'heads-1'])).toEqual(SNAPSHOT)
  })

  describe('while v1, which may be password-derived, is the active data key', () => {
    it('stays on plaintext storage', async () => {
      keys = await createKeyring(['1'])

      const local = await open()

      expect(local.mode).toBe('plaintext')
      expect(await databaseExists(getSealedAutomergeDBName(ACCOUNT))).toBe(false)
    })

    it('seals once a newer key is active', async () => {
      await (await open({ keys: await createKeyring(['1']) })).storage.close()

      expect((await open()).mode).toBe('sealed')
    })

    it('keeps using a device key it already has', async () => {
      await (await open()).storage.close()
      keys.setActiveVersion('1')

      expect((await open()).mode).toBe('sealed')
    })
  })

  it('refuses to create a key over sealed records whose key is missing, and keeps them', async () => {
    const local = await open()
    await local.storage.save([DOC, 'snapshot', 'heads-1'], SNAPSHOT)
    await local.storage.close()
    const sealed = new VaultIndexedDBStorageAdapter(getSealedAutomergeDBName(ACCOUNT), { version: 1, extraStores: ['meta'] })
    // Simulates a lost wrap; a real meta store is never cleared on its own
    await sealed.putMeta(DSK_KEY, undefined)
    await sealed.close()

    await expect(open()).rejects.toBeInstanceOf(LocalKeyUnavailableError)
    expect(await readSealedMeta(DSK_KEY)).toBeUndefined()
    const sealedAgain = new VaultIndexedDBStorageAdapter(getSealedAutomergeDBName(ACCOUNT), { version: 1, extraStores: ['meta'] })
    expect(await sealedAgain.has([DOC, 'snapshot', 'heads-1'])).toBe(true)
    await sealedAgain.close()
  })

  it('reports the missing key version when the wrapping key is not loaded', async () => {
    keys = await createKeyring(['1', '2'])
    await (await open()).storage.close()
    keys = await createKeyring(['1'])

    const error = await open().catch(err => err)

    expect(error).toBeInstanceOf(LocalKeyUnavailableError)
    expect(error.kver).toBe('2')
  })

  it('leaves plaintext stores alone without an upgrade', async () => {
    await (await open()).storage.close()
    await seedPlaintextChunks()
    await new IndexStore(ACCOUNT).saveIndex({ accountId: ACCOUNT, itemIds: ['a' as ItemId] })

    const local = await open({ upgrade: undefined })

    expect(local).toMatchObject({ mode: 'sealed', retired: true })
    expect(await local.storage.has([DOC, 'snapshot', 'heads-1'])).toBe(false)
    expect(await new IndexStore(ACCOUNT, { cipher: local.cipher }).getIndex()).toBeNull()
    expect(await databaseExists(getAutomergeDBName(ACCOUNT))).toBe(true)
    expect(await new IndexStore(ACCOUNT).getIndex()).toMatchObject({ itemIds: ['a'] })
    expect(retire).not.toHaveBeenCalled()
  })

  describe('upgrading plaintext data', () => {
    it('copies document chunks, the storage ID and the index, then retires the plaintext stores', async () => {
      await seedPlaintextChunks()
      const index = { accountId: ACCOUNT, itemIds: ['item-1'], tombstoneIds: [], metadata: { sort: 'name' } }
      await new IndexStore(ACCOUNT).saveIndex(index as unknown as AutomergeIndexDocument)

      const local = await open()

      expect(local).toMatchObject({ mode: 'sealed', retired: true })
      expect(await readChunk(local.storage, [DOC, 'snapshot', 'heads-1'])).toEqual(SNAPSHOT)
      expect(await readChunk(local.storage, [DOC, 'incremental', 'change-1'])).toEqual(INCREMENTAL)
      expect(await readChunk(local.storage, ['storage-adapter-id'])).toEqual(new TextEncoder().encode('storage-1'))
      expect(await local.storage.has([DOC, 'sync-state'])).toBe(false)
      expect(await new IndexStore(ACCOUNT, { cipher: local.cipher }).getIndex()).toEqual(index)
      expect(await readSealedMeta(UPGRADED_AT_KEY)).toEqual(expect.any(Number))
      expect(retire).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT }))
    })

    it('copies again safely, keeping the sealed storage ID and merging deletions', async () => {
      await seedPlaintextChunks()
      await new IndexStore(ACCOUNT).saveIndex({ accountId: ACCOUNT, itemIds: ['a' as ItemId, 'b' as ItemId] })
      retire.mockResolvedValue(false)
      const first = await open()
      await first.storage.save(['storage-adapter-id'], new TextEncoder().encode('storage-sealed'))
      await new IndexStore(ACCOUNT, { cipher: first.cipher }).saveIndex({
        accountId: ACCOUNT, itemIds: ['a' as ItemId, 'b' as ItemId, 'c' as ItemId], metadata: { sort: 'sealed' },
      })
      await first.storage.close()
      // An old build's tab deleted b in the plaintext stores since
      await new IndexStore(ACCOUNT).saveIndex({
        accountId: ACCOUNT, itemIds: ['a' as ItemId], tombstoneIds: ['b' as ItemId], metadata: { sort: 'plain' },
      })

      const second = await open()

      expect(await readChunk(second.storage, ['storage-adapter-id'])).toEqual(new TextEncoder().encode('storage-sealed'))
      expect(await readChunk(second.storage, [DOC, 'snapshot', 'heads-1'])).toEqual(SNAPSHOT)
      const merged = (await new IndexStore(ACCOUNT, { cipher: second.cipher }).getIndex())!
      expect(new Set(merged.itemIds)).toEqual(new Set(['a', 'c']))
      expect(merged.tombstoneIds).toEqual(['b'])
      expect(merged.metadata).toEqual({ sort: 'sealed' })
      expect(second.retired).toBe(false)
    })

    it('reports a plaintext index left after a failed retirement as not retired, and retires it next time', async () => {
      await new IndexStore(ACCOUNT).saveIndex({ accountId: ACCOUNT, itemIds: [] })
      retire.mockResolvedValueOnce(false)

      const first = await open()
      expect(first.retired).toBe(false)
      await first.storage.close()

      const second = await open()
      expect(retire).toHaveBeenCalledTimes(2)
      expect(second.retired).toBe(true)
    })

    describe('running out of space', () => {
      function failSealedSaves(): void {
        const save = VaultIndexedDBStorageAdapter.prototype.save
        vi.spyOn(VaultIndexedDBStorageAdapter.prototype, 'save').mockImplementation(async function (
          this: VaultIndexedDBStorageAdapter, key, data,
        ) {
          if ((this as unknown as { databaseName: string }).databaseName === getSealedAutomergeDBName(ACCOUNT)) {
            throw new DOMException('Quota exceeded', 'QuotaExceededError')
          }
          return save.call(this, key, data)
        })
      }

      it('runs on the plaintext stores until the first copy finishes', async () => {
        await seedPlaintextChunks()
        failSealedSaves()
        const onQuotaFallback = vi.fn()

        const local = await open({ onQuotaFallback })

        expect(local.mode).toBe('plaintext')
        expect(onQuotaFallback).toHaveBeenCalledTimes(1)
        expect(await readChunk(local.storage, [DOC, 'snapshot', 'heads-1'])).toEqual(SNAPSHOT)
      })

      it('stays sealed once a copy has finished', async () => {
        retire.mockResolvedValue(false)
        await seedPlaintextChunks()
        await (await open()).storage.close()
        failSealedSaves()

        const local = await open({ onQuotaFallback: vi.fn() })

        expect(local).toMatchObject({ mode: 'sealed', retired: false })
      })
    })
  })
})
