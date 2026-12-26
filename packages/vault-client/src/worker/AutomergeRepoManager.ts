import { runStorageOperation } from '../utils/storageManager'
import { LocalDocs, type Chunk, type DocChunkStorage, type LocalDocsOptions } from './LocalDocs'
import type { VaultIndexedDBStorageAdapter } from './VaultIndexedDBStorageAdapter'
import { createLogger } from '../utils/logger'

const log = createLogger('AutomergeRepoManager')

export interface AutomergeStorageAdapter extends DocChunkStorage {
  load(key: string[]): Promise<Uint8Array | undefined>
  has(key: string[]): Promise<boolean>
}

class QuotaHandlingStorageAdapter implements AutomergeStorageAdapter {
  constructor(private delegate: AutomergeStorageAdapter) {}

  async load(key: string[]): Promise<Uint8Array | undefined> {
    return runStorageOperation(() => this.delegate.load(key))
  }

  async save(key: string[], data: Uint8Array): Promise<void> {
    return runStorageOperation(() => this.delegate.save(key, data))
  }

  async remove(key: string[]): Promise<void> {
    return runStorageOperation(() => this.delegate.remove(key))
  }

  async loadRange(keyPrefix: string[], isWanted?: (key: string[]) => boolean): Promise<Chunk[]> {
    return runStorageOperation(() => this.delegate.loadRange(keyPrefix, isWanted))
  }

  async removeRange(keyPrefix: string[]): Promise<void> {
    return runStorageOperation(() => this.delegate.removeRange(keyPrefix))
  }

  async has(key: string[]): Promise<boolean> {
    return runStorageOperation(() => this.delegate.has(key))
  }
}

/**
 * Owns the account's docs and the storage they're kept in, which it closes on stop
 */
export class AutomergeRepoManager {
  readonly docs: LocalDocs
  /** The docs' storage, with quota failures handled */
  readonly storage: AutomergeStorageAdapter
  private isClosed = false

  constructor(
    private readonly accountId: string,
    private readonly indexedDbAdapter: VaultIndexedDBStorageAdapter,
    options?: LocalDocsOptions,
  ) {
    this.storage = new QuotaHandlingStorageAdapter(indexedDbAdapter)

    this.docs = new LocalDocs(this.storage, options)
  }

  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true

    try {
      await this.docs.shutdown()
    } catch (err) {
      log.error(`Error storing the docs of ${this.accountId}:`, err)
    }

    // Note: Do not clear storage through the adapter on close. Database deletion
    // during logout is handled by the main thread (deleteDatabase in clearAccountLocalData)
    // after the worker has cleanly closed its open connections. Calling indexedDbAdapter.clear()
    // via an open connection creates versionchange conflicts and blocks deleteDatabase.
    try {
      await this.indexedDbAdapter.close()
    } catch (err) {
      log.error(`Error closing IndexedDB connection for ${this.accountId}:`, err)
    }
  }
}
