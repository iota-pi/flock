import localforage from 'localforage'
import { runStorageOperation } from '../utils/storageManager'
import { getVaultStorageNames, type VaultStorageNames } from './storageNames'

export interface CreateAccountStoreOptions {
  /** The database to use instead of the store's own */
  name?: string
  /**
   * Creates the database again if it's deleted after this opened it, as when the user clears the
   * site's data. Otherwise every later request rejects, since a session that carried on with an empty
   * database would save only some of its keys there. Only for clearing data.
   */
  recreateIfDeleted?: boolean
}

const DB_PREFIX_KEY_BY_STORE: Record<string, keyof VaultStorageNames['accountPrefixes']> = {
  'manual-recovery-items': 'manualRecoveryDatabase',
  'sync-metadata': 'syncMetadataDatabase',
}

const DEFAULT_DESCRIPTION_BY_STORE: Record<string, string> = {
  'sync-metadata': 'Consolidated vault sync metadata for an account',
}

export function getAccountDatabaseName(storeName: string, accountId: string): string {
  const prefixes = getVaultStorageNames().accountPrefixes
  const prefixKey = DB_PREFIX_KEY_BY_STORE[storeName]
  if (prefixKey) {
    return `${prefixes[prefixKey]}${accountId}`
  }
  return `${prefixes.accountStoreDatabase}${storeName}_${accountId}`
}

export function resolveAccountStoreConfig(
  storeName: string,
  accountId: string,
  options?: CreateAccountStoreOptions
): { name: string; storeName: string; description?: string } {
  const name = options?.name ?? getAccountDatabaseName(storeName, accountId)
  const config: { name: string; storeName: string; description?: string } = {
    name,
    storeName,
  }
  const description = DEFAULT_DESCRIPTION_BY_STORE[storeName]
  if (description) {
    config.description = description
  }
  return config
}

const storageInstances = new Map<string, LocalForage>()

/**
 * Creates or retrieves a cached LocalForage instance for an account-scoped store.
 * Instances are cached by database name and store name to avoid connection pool proliferation.
 *
 * `failIfDeleted` is an option that our patch adds to localforage (`.yarn/patches`), which otherwise
 * creates an empty database when it reconnects to one that's gone.
 */
export function createAccountStore(
  storeName: string,
  accountId: string,
  options?: CreateAccountStoreOptions
): LocalForage {
  const config = resolveAccountStoreConfig(storeName, accountId, options)
  const failIfDeleted = !options?.recreateIfDeleted
  const cacheKey = `${config.name}::${config.storeName}::${failIfDeleted}`
  let instance = storageInstances.get(cacheKey)
  if (!instance) {
    const patchedConfig: LocalForageOptions & { failIfDeleted: boolean } = { ...config, failIfDeleted }
    instance = localforage.createInstance(patchedConfig)
    storageInstances.set(cacheKey, instance)
  }
  return instance
}

/**
 * Clears the in-memory cache of LocalForage instances.
 */
export function clearAccountStoreInstancesCacheForTesting(): void {
  storageInstances.clear()
}

/**
 * Clears the underlying storage data for a specific account store. The page does this, and outlives the
 * sessions that use the store, so it must work whether or not the database was deleted in between.
 */
export async function clearAccountStore(
  storeName: string,
  accountId: string,
  options?: CreateAccountStoreOptions
): Promise<void> {
  if (!accountId) return
  const store = createAccountStore(storeName, accountId, { ...options, recreateIfDeleted: true })
  await runStorageOperation(() => store.clear())
}
