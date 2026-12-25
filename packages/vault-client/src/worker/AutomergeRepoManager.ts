import type { StorageAdapterInterface, Chunk } from '@automerge/automerge-repo/slim'

import { runStorageOperation } from '../utils/storageManager'
import { LocalDocs } from './LocalDocs'
import type { VaultIndexedDBStorageAdapter } from './VaultIndexedDBStorageAdapter'
import { createLogger } from '../utils/logger'

const log = createLogger('AutomergeRepoManager')

export interface AutomergeStorageAdapter extends StorageAdapterInterface {
  has(key: string[]): Promise<boolean>
}

class QuotaHandlingStorageAdapter implements AutomergeStorageAdapter {
  private isFlushed = false

  constructor(private delegate: AutomergeStorageAdapter) {}

  /**
   * Marks the docs as shut down, which has saved each of them. Any save after that is dropped, since
   * the database has closed.
   */
  markFlushed(): void {
    this.isFlushed = true
  }

  async load(key: string[]): Promise<Uint8Array | undefined> {
    return runStorageOperation(() => this.delegate.load(key))
  }

  async save(key: string[], data: Uint8Array): Promise<void> {
    if (this.isFlushed) return
    return runStorageOperation(() => this.delegate.save(key, data))
  }

  async remove(key: string[]): Promise<void> {
    return runStorageOperation(() => this.delegate.remove(key))
  }

  async loadRange(keyPrefix: string[]): Promise<Chunk[]> {
    return runStorageOperation(() => this.delegate.loadRange(keyPrefix))
  }

  async removeRange(keyPrefix: string[]): Promise<void> {
    return runStorageOperation(() => this.delegate.removeRange(keyPrefix))
  }

  async has(key: string[]): Promise<boolean> {
    return runStorageOperation(() => this.delegate.has(key))
  }
}

export interface AutomergeRepoManagerOptions {
  /** The least time between a doc's saves (`LocalDocs`' default otherwise) */
  saveDebounceRate?: number
}

/**
 * Owns the account's docs and the storage they're kept in, which it closes on stop
 */
export class AutomergeRepoManager {
  readonly repo: LocalDocs
  /** The docs' storage, with quota failures handled */
  readonly storage: AutomergeStorageAdapter
  private readonly quotaStorage: QuotaHandlingStorageAdapter
  private isClosed = false

  constructor(
    private readonly accountId: string,
    private readonly indexedDbAdapter: VaultIndexedDBStorageAdapter,
    options?: AutomergeRepoManagerOptions,
  ) {
    this.quotaStorage = new QuotaHandlingStorageAdapter(indexedDbAdapter)
    this.storage = this.quotaStorage

    this.repo = new LocalDocs(this.storage, options?.saveDebounceRate)
  }

  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true

    try {
      await this.repo.shutdown()
    } catch (err) {
      log.error(`Error storing the docs of ${this.accountId}:`, err)
    }
    this.quotaStorage.markFlushed()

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
