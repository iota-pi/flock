import {
  getSecurityParams,
  isReencryptionPending,
  lockVaultKeys,
  loginVault,
  reencryptAllItems,
  resumeReencryption,
  upgradeKeyDerivation,
} from '@vault/client'
import {
  beginSync,
  changeToArgon2id,
  finishMigration,
  isMigrationComplete,
  KeyDerivationDowngradeError,
  OfflineError,
  needsReencryption,
  describeBlockers,
  reencryptOutdatedItems,
  startMigration,
} from './migration'
import { MigrationBridge } from './migrationBridge'
import { clearLegacyLocalData } from './legacy/localData'
import * as clientModule from '@vault/client'
import type { ItemId } from '@vault/shared'
import * as migrationBridgeModule from './migrationBridge'
import * as localDataModule from './legacy/localData'
import { spyOnExports } from '../utils/testUtils'

const ARGON2ID = { algorithm: 'argon2id' as const, memoryKiB: 65536, passes: 3, parallelism: 1 }

beforeEach(() => {
  spyOnExports(clientModule, {
    getSecurityParams: vi.fn(),
    loginVault: vi.fn(),
    lockVaultKeys: vi.fn(),
    upgradeKeyDerivation: vi.fn(),
    isReencryptionPending: vi.fn().mockReturnValue(false),
    reencryptAllItems: vi.fn(),
    resumeReencryption: vi.fn(),
  })
  spyOnExports(migrationBridgeModule, {
    MigrationBridge: {
      initialize: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
    },
    setMigrationAccount: vi.fn(),
  })
  spyOnExports(localDataModule, {
    clearLegacyLocalData: vi.fn().mockResolvedValue(undefined),
  })
})

describe('migration', () => {
  const assign = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    vi.stubGlobal('location', { ...window.location, assign })
    vi.mocked(loginVault).mockResolvedValue({ keyDerivationUpgraded: false, biometricsCleared: false })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('refuses to start offline', async () => {
    vi.mocked(getSecurityParams).mockRejectedValue(new Error('fetch failed'))

    await expect(startMigration('acct-1', 'password')).rejects.toBeInstanceOf(OfflineError)
    expect(loginVault).not.toHaveBeenCalled()
  })

  it('logs in a PBKDF2 account with its parameters and asks for a new password, before starting sync', async () => {
    vi.mocked(getSecurityParams).mockResolvedValue({ salt: 'salt', iterations: 100_000, saltVersion: 0, dataVersion: 0 })

    await expect(startMigration('acct-1', 'password')).resolves.toEqual({ needsNewPassword: true })

    expect(loginVault).toHaveBeenCalledWith({
      account: 'acct-1',
      password: 'password',
      salt: 'salt',
      iterations: 100_000,
      saltVersion: 0,
    })
    expect(MigrationBridge.initialize).not.toHaveBeenCalled()
  })

  it('needs no new password once the account is on Argon2id', async () => {
    vi.mocked(getSecurityParams).mockResolvedValue({ salt: 'salt', saltVersion: 1, kdf: ARGON2ID, dataVersion: 1 })

    await expect(startMigration('acct-1', 'password')).resolves.toEqual({ needsNewPassword: false })
    expect(loginVault).toHaveBeenCalledWith(expect.objectContaining({ kdf: ARGON2ID }))
  })

  it('refuses PBKDF2 parameters for an account this device knows uses Argon2id', async () => {
    localStorage.setItem('FlockVaultMeta', JSON.stringify({ account: 'acct-1', salt: 'salt', saltVersion: 1, kdf: ARGON2ID }))
    vi.mocked(getSecurityParams).mockResolvedValue({ salt: 'salt', iterations: 100_000, saltVersion: 1, dataVersion: 1 })

    await expect(startMigration('acct-1', 'password')).rejects.toBeInstanceOf(KeyDerivationDowngradeError)
    expect(loginVault).not.toHaveBeenCalled()
  })

  it('still refuses PBKDF2 parameters after another account has logged in on this device', async () => {
    localStorage.setItem('FlockVaultMeta', JSON.stringify({
      account: 'acct-2',
      accounts: {
        'acct-1': { salt: 'salt', saltVersion: 1, kdf: ARGON2ID, keyDerivation: 'argon2id', usedArgon2id: true },
        'acct-2': { salt: 'salt-2', saltVersion: 1, kdf: ARGON2ID, keyDerivation: 'argon2id', usedArgon2id: true },
      },
    }))
    vi.mocked(getSecurityParams).mockResolvedValue({ salt: 'salt', iterations: 100_000, saltVersion: 1, dataVersion: 1 })

    await expect(startMigration('acct-1', 'password')).rejects.toBeInstanceOf(KeyDerivationDowngradeError)
    expect(loginVault).not.toHaveBeenCalled()
  })

  it('changes the password with the vault, then starts sync separately', async () => {
    await changeToArgon2id('acct-1', 'new-password')
    expect(upgradeKeyDerivation).toHaveBeenCalledWith('acct-1', 'new-password')
    expect(MigrationBridge.initialize).not.toHaveBeenCalled()

    await beginSync('acct-1')
    expect(MigrationBridge.initialize).toHaveBeenCalledWith('acct-1')
  })

  describe('reencryptOutdatedItems', () => {
    const fresh = { succeeded: ['item-1' as ItemId], failed: [] }
    const onProgress = vi.fn()
    const options = { signal: new AbortController().signal }

    beforeEach(() => {
      vi.mocked(reencryptAllItems).mockResolvedValue(fresh)
    })

    it('rotates the key and re-encrypts everything', async () => {
      await expect(reencryptOutdatedItems('acct-1', onProgress, options)).resolves.toBe(fresh)

      expect(reencryptAllItems).toHaveBeenCalledWith(MigrationBridge, 'acct-1', onProgress, options)
      expect(resumeReencryption).not.toHaveBeenCalled()
    })

    it('resumes an unfinished run without rotating again', async () => {
      const resumed = { succeeded: [], failed: [{ itemId: 'item-2' as ItemId, error: 'too large' }] }
      vi.mocked(isReencryptionPending).mockReturnValue(true)
      vi.mocked(resumeReencryption).mockResolvedValue(resumed)

      await expect(reencryptOutdatedItems('acct-1', onProgress, options)).resolves.toBe(resumed)

      expect(resumeReencryption).toHaveBeenCalledWith(MigrationBridge, 'acct-1', onProgress, options)
      expect(reencryptAllItems).not.toHaveBeenCalled()
    })

    it('starts a new run when the unfinished one stopped before it rotated, leaving nothing to resume', async () => {
      vi.mocked(isReencryptionPending).mockReturnValue(true)
      vi.mocked(resumeReencryption).mockResolvedValue({ succeeded: [], failed: [] })

      await expect(reencryptOutdatedItems('acct-1', onProgress, options)).resolves.toBe(fresh)
    })
  })

  it.each([
    [['unboundSnapshots'], true],
    [['passwordDerivedDataKey', 'legacySettings'], true],
    [['legacyCipherItems', 'legacyKeyDerivation'], false],
    [[], false],
  ])('needsReencryption(%j) is %s', (blockers, expected) => {
    expect(needsReencryption(blockers)).toBe(expected)
  })

  it('cleans up, locks and returns to the main app', async () => {
    await finishMigration('acct-1')

    expect(clearLegacyLocalData).toHaveBeenCalledWith('acct-1')
    expect(MigrationBridge.shutdown).toHaveBeenCalledWith({ clearLocalData: false, accountId: 'acct-1' })
    expect(lockVaultKeys).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledWith('/')
  })

  it('is complete once each level reaches its minimum', () => {
    expect(isMigrationComplete({ device: 4, account: 2, blockers: [] })).toBe(true)
    expect(isMigrationComplete({ device: 4, account: 1, blockers: ['legacyKeyDerivation'] })).toBe(false)
    // A device whose local data isn't sealed yet
    expect(isMigrationComplete({ device: 2, account: 2, blockers: [] })).toBe(false)
    // A device that has sealed its local data but not reset its sync state or moved its sync records
    expect(isMigrationComplete({ device: 3, account: 2, blockers: [] })).toBe(false)
  })

  it('describes what is left, with the item counts the server sent', () => {
    expect(describeBlockers({
      blockers: ['legacyKeyDerivation', 'passwordDerivedDataKey', 'unboundSnapshots'],
      blockedItems: { passwordDerivedDataKey: 12, unboundSnapshots: 1 },
    })).toBe(
      'The encryption settings for your password, '
      + 'Items still encrypted with a key made from your old password (12 items), '
      + 'Items that have not been re-encrypted yet (1 item)',
    )
    expect(describeBlockers({ blockers: ['passwordDerivedDataKey'], blockedItems: { passwordDerivedDataKey: 0 } }))
      .toBe('Items still encrypted with a key made from your old password')
  })
})
