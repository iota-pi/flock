// Main-thread entry point: accounts, sessions and keys, the sync client and the app's configuration
// hooks. The sync worker's entry point is `@vault/client/worker`, and storage names are configured
// through `@vault/client/storageNames`.

export {
  changePassword,
  clearVaultDeviceData,
  confirmAccountPassword,
  createVaultAccount,
  getActiveKeyVersion,
  loginVault,
  upgradeKeyDerivation,
} from './keys/vault'
export { IncorrectPasswordError } from './keys/passwordErrors'
export {
  BackupPasswordRequiredError,
  createBackupFile,
  InvalidBackupFileError,
  openBackupFile,
} from './keys/backupFile'
export { lockVaultKeys } from './keys/session'
export { enableBiometrics, unlockWithBiometrics, StaleBiometricKeyError } from './keys/biometrics'
export {
  clearBiometricData,
  readBiometricData,
  hasBiometricData,
  subscribeBiometrics,
} from './keys/biometricStore'
export { isWebAuthnPrfSupported } from './keys/webauthn'
export { hasUsedArgon2id, readStoredMetadata } from './keys/storedMetadata'
export { configureVaultHost, type VaultHostHooks } from './keys/vaultHost'
export type { KeyProvider } from './keys/Keyring'
export { createAccount, deleteAccountItems, deleteAccountRecord, getSecurityParams } from './keys/AccountClient'
export { announceVaultLocked, announceVaultRemoved, type VaultBroadcastEvent } from './keys/vaultEvents'
export {
  UnsupportedKeyDerivationError,
  type CryptoResult,
  type DeriveLegacyKey,
} from './keys/crypto'
export type { KdfParams } from './keys/kdf'
export {
  reencryptAllItems,
  resumePendingReencryption,
  resumeReencryption,
  type ReencryptionTarget,
} from './keys/reencrypt'
export { isReencryptionPending } from './keys/reencryptPending'
export { hasApiAuthToken } from './keys/runtime'
export { ApiHttpError, getTrackedFetch } from './keys/trackedFetch'
export { configureVaultEndpoint, createVaultLinks, initVaultTrpcClient } from './keys/vaultTrpcClient'

export { createSyncBridge, type SyncBridgeOptions, type SyncBridgeService } from './client/SyncBridge'
export { LocalDataCleanupError } from './client/localDataCleanup'
export type { SyncStateSink, SyncTelemetry } from './client/host'
export { isAnyTabActive } from './shared/activeTab'
export type {
  DataVersionStatus,
  MigrationRequiredReason,
  MutationFailure,
  MutationType,
  ReencryptCallOptions,
  ReencryptResult,
  SyncDiagnostics,
  StuckItems,
  StuckReason,
  SyncProgress,
  SyncStatus,
  UnsyncedChanges,
  VaultDoc,
  VaultMetadata,
} from './shared/types'
export type { ManualRecoveryDetail, ManualRecoveryEntry, ManualRecoveryKind } from './shared/manualRecoveryStore'
export { getOnlineState } from './utils/onlineStatus'
export { ensurePersistentStorage } from './utils/storageQuota'
export { fireAndForget } from './utils/fireAndForget'
