/// <reference lib="webworker" />
// Stops Zod trying `new Function`, which the CSP forbids
import '../zodConfig'
import env from '../../env'
import { exposeSyncWorker } from '@vault/client/worker'
import { FLOCK_STORAGE_NAMES } from './storageNames'
import { flockSyncDomain } from './syncDomain'
import { hasLegacyLocalData, MIN_DEVICE_DATA_VERSION } from '../../migrate/detection'
import { SEALED_DATA_VERSION } from '../../shared/flockDataVersion'

exposeSyncWorker({
  endpoint: env.VAULT_ENDPOINT,
  storageNames: FLOCK_STORAGE_NAMES,
  domain: flockSyncDomain,
  // Older local data goes through the migration app (src/migrate/) instead
  minDataVersion: MIN_DEVICE_DATA_VERSION,
  hasLegacyLocalData,
  // Local data is sealed (the bridge passes the keyring). A device with plaintext data is below the
  // device gate, so the migration app copies it into the sealed stores.
  sealedDataVersion: SEALED_DATA_VERSION,
  // No `legacy` hooks: the device gate is at the sync reset's level, so only the migration app runs them
})
