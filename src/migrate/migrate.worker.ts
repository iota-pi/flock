/// <reference lib="webworker" />
// Stops Zod trying `new Function`, which the CSP forbids
import '../app/zodConfig'
import env from '../env'
import { exposeSyncWorker, upgradeLocalEncryption } from '@vault/client/worker'
import { FLOCK_STORAGE_NAMES } from '../app/vault/storageNames'
import { flockSyncDomain } from '../app/vault/syncDomain'
import { decodeLegacyCipherItem } from './legacy/legacyItems'
import { flockLegacySettings } from './legacy/legacySettings'
import { migrateLegacyLocalData } from './legacy/localData'
import { SEALED_DATA_VERSION, SYNC_RESET_DATA_VERSION } from '../shared/flockDataVersion'

// The main app's engine plus every legacy hook. No `minDataVersion`: this is where data below it goes.
exposeSyncWorker({
  endpoint: env.VAULT_ENDPOINT,
  storageNames: FLOCK_STORAGE_NAMES,
  domain: flockSyncDomain,
  sealedDataVersion: SEALED_DATA_VERSION,
  // Only this worker passes these. Each goes when its level is retired (docs/vault-extraction.md).
  legacy: {
    decodeLegacyItem: decodeLegacyCipherItem,
    legacySettings: flockLegacySettings,
    migrateLocalData: migrateLegacyLocalData,
    // A device that synced within the hour would otherwise not fetch the manifest, and so miss any legacy rows
    fetchManifestEverySession: true,
    // With no `minDataVersion`, the sync reset runs here, and the device level waits for it to finish
    syncResetDataVersion: SYNC_RESET_DATA_VERSION,
    // Uploads the snapshots written before snapshots had heads, which the level waits for
    uploadHeadlessSnapshots: true,
    // Deletes docs left live under an index tombstone by builds that tombstoned the index first
    reapplyLostDeletes: true,
    // Copies plaintext local data into the sealed stores and retires the plaintext ones
    upgradeLocalEncryption,
  },
})
