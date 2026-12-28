import type { AutomergeIndexDocument } from '../docStore/AutomergeDocStore'
import { LocalDataUnreadableError, type LocalCipher } from '../localEncryption/LocalCipher'
import { SYNC_METADATA_KEYS } from '../../shared/syncMetadataStorage'
import type { KeyValueStore } from '../../utils/KeyValueStore'

export interface IndexStoreOptions {
  /** Seals the index with the device storage key, under its own key (`indexDocSealed`) */
  cipher?: LocalCipher
}

const { INDEX_DOC, INDEX_DOC_SEALED } = SYNC_METADATA_KEYS

function isPresent(value: unknown): boolean {
  return value !== null && value !== undefined
}

export class IndexStore {
  private readonly cipher?: LocalCipher

  constructor(private readonly store: KeyValueStore, options: IndexStoreOptions = {}) {
    this.cipher = options.cipher
  }

  /** The stored index, or null only if there is none: one that can't be read or decrypted throws */
  async getIndex(): Promise<AutomergeIndexDocument | null> {
    const stored = await this.store.get<unknown>(this.cipher ? INDEX_DOC_SEALED : INDEX_DOC)
    if (!isPresent(stored)) return null
    if (!this.cipher) return stored as AutomergeIndexDocument
    try {
      const bytes = await this.cipher.open({ store: 'index' }, stored)
      return JSON.parse(new TextDecoder().decode(bytes)) as AutomergeIndexDocument
    } catch (error) {
      // Its tombstones stop deleted items coming back, so an unreadable index must stop sync
      throw new LocalDataUnreadableError("This device's item index could not be decrypted", { cause: error })
    }
  }

  async saveIndex(indexDoc: AutomergeIndexDocument): Promise<void> {
    if (!this.cipher) {
      await this.store.write({ put: { [INDEX_DOC]: indexDoc } })
      return
    }
    const sealed = await this.cipher.seal({ store: 'index' }, new TextEncoder().encode(JSON.stringify(indexDoc)))
    await this.store.write({ put: { [INDEX_DOC_SEALED]: sealed } })
  }

  /** Whether an index exists in either layout, checked without decrypting it */
  async hasIndex(): Promise<boolean> {
    return (await this.store.getMany([INDEX_DOC, INDEX_DOC_SEALED])).some(isPresent)
  }
}
