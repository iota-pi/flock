// Sync worker entry point: starts the engine and declares the hooks an app implements for it. Import
// it only from the app's worker, so the engine stays out of the main bundle.

export { exposeSyncWorker, type SyncWorkerConfig } from './sync.worker'
export * from './domain'
// The library's `LegacyHooks.upgradeLocalEncryption`, for a migration app to pass
export { upgradeLocalEncryption } from './localEncryption/LocalEncryptionUpgrade'
export type { ExportedKeyring, KeyProvider } from '../keys/Keyring'
export type { MigrationRequiredReason } from '../shared/types'

// Storage primitives for `LegacyHooks.migrateLocalData`, which runs before the engine reads
// its stores
export { createManualRecoveryStore } from '../shared/manualRecoveryStore'
export { createSyncMetadataStore, SYNC_METADATA_KEYS, type PersistedSyncCursors } from '../shared/syncMetadataStorage'
export type { KeyValueStore } from '../utils/KeyValueStore'
export { runStorageOperation } from '../utils/storageManager'
export { databaseExists } from '../utils/databaseExists'
export { importItemSyncRecords, importPendingMarks, type ItemSyncRecord } from './stores/itemSyncRecords'
