import type { StorageKey } from '../LocalDocs'
import { VaultIndexedDBStorageAdapter } from '../VaultIndexedDBStorageAdapter'
import { getAutomergeDBName } from '../../shared/localDatabaseNames'
import { IndexStore } from '../stores/IndexStore'
import { mergeIndexDocuments } from '../docStore/AutomergeIndexManager'
import { databaseExists as defaultDatabaseExists } from '../../utils/databaseExists'
import { retireLegacyStores as defaultRetireLegacyStores, type RetireLegacyStoresOptions } from './retireLegacyStores'
import { UPGRADED_AT_KEY } from './openLocalStorage'
import type { LocalEncryptionUpgradeContext } from '../domain'

const PAGE_SIZE = 200
const STORAGE_ADAPTER_ID_KEY: StorageKey = ['storage-adapter-id']

export interface LocalEncryptionUpgradeDeps extends LocalEncryptionUpgradeContext {
  databaseExists?: (name: string) => Promise<boolean>
  retireLegacyStores?: (options: RetireLegacyStoresOptions) => Promise<boolean>
}

/**
 * Copies a device's plaintext local data into the sealed stores, then retires the plaintext stores.
 * Runs at every start of the migration app, under the account's local data lock: it costs a couple of
 * existence checks once nothing plaintext is left, and merges in anything an old build's tab has
 * written since.
 *
 * Every step is idempotent, so a crash at any point resumes at the next start:
 * - Automerge chunks are keyed by content hash, so copying one again writes the same bytes.
 * - The index is merged, never replaced.
 */
export class LocalEncryptionUpgrade {
  private readonly databaseExists: (name: string) => Promise<boolean>
  private readonly retireLegacyStores: (options: RetireLegacyStoresOptions) => Promise<boolean>

  constructor(private readonly deps: LocalEncryptionUpgradeDeps) {
    this.databaseExists = deps.databaseExists ?? defaultDatabaseExists
    this.retireLegacyStores = deps.retireLegacyStores ?? defaultRetireLegacyStores
  }

  /** Returns whether the device is left with no plaintext stores */
  async run(): Promise<{ retired: boolean }> {
    const { accountId, sealed, syncMetadata } = this.deps
    const hasAutomerge = await this.databaseExists(getAutomergeDBName(accountId))
    const plaintextIndex = await new IndexStore(syncMetadata).getIndex()

    if (hasAutomerge) await this.copyChunks()
    if (plaintextIndex) await this.mergeIndex()
    if ((await sealed.getMeta(UPGRADED_AT_KEY)) === undefined) {
      await sealed.putMeta(UPGRADED_AT_KEY, Date.now())
    }

    if (!hasAutomerge && !plaintextIndex) return { retired: true }
    const retired = await this.retireLegacyStores({ accountId, syncMetadata, onRetiring: this.deps.onRetiring })
    return { retired }
  }

  /**
   * Copies document chunks. `sync-state` records are left behind: they're per peer rather than by
   * content, so a copy could overwrite newer state, and the sync protocol rebuilds them.
   */
  private async copyChunks(): Promise<void> {
    const { sealed } = this.deps
    const plaintext = new VaultIndexedDBStorageAdapter(getAutomergeDBName(this.deps.accountId))
    try {
      const hasStorageId = await sealed.has(STORAGE_ADAPTER_ID_KEY)
      let after: StorageKey | undefined
      while (true) {
        const page = await plaintext.loadPage(after, PAGE_SIZE)
        if (page.length === 0) break
        const toCopy = page.filter(chunk => {
          if (!chunk.data) return false
          const kind = chunk.key[1]
          if (kind === 'snapshot' || kind === 'incremental') return true
          // Keeps the storage ID that an older build's sync states refer to, on the first copy only
          return !hasStorageId && chunk.key.length === 1 && chunk.key[0] === STORAGE_ADAPTER_ID_KEY[0]
        })
        await Promise.all(toCopy.map(chunk => sealed.save(chunk.key, chunk.data!)))
        after = page[page.length - 1].key
      }
    } finally {
      await plaintext.close()
    }
  }

  /**
   * Merges the plaintext index into the sealed one. On a re-import (an old build's tab wrote to the
   * plaintext stores since), deletions from either side hold and the sealed side's settings win.
   */
  private async mergeIndex(): Promise<void> {
    const { syncMetadata, cipher } = this.deps
    const plaintext = await new IndexStore(syncMetadata).getIndex()
    if (!plaintext) return
    const sealedStore = new IndexStore(syncMetadata, { cipher })
    const current = await sealedStore.getIndex()
    const merged = current
      ? mergeIndexDocuments(current, plaintext, { tombstonesWin: true, metadata: 'local' })
      : plaintext
    await sealedStore.saveIndex(merged)
  }
}

/**
 * The library's `LegacyHooks.upgradeLocalEncryption`: copies a device's plaintext local data into the
 * sealed stores, then retires the plaintext stores. An app passes it only in its migration app, so its
 * main app builds none of this.
 */
export function upgradeLocalEncryption(context: LocalEncryptionUpgradeContext): Promise<{ retired: boolean }> {
  return new LocalEncryptionUpgrade(context).run()
}
