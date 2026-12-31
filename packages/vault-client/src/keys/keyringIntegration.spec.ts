import {
  initialiseVault,
  loginVault,
  storeVault,
  rotateVaultKey,
  exportKeyringData,
  hasVaultKey,
  reloadKeyringFromStorage,
  clearVaultDeviceData,
  syncKeyringFromServer,
  confirmAccountPassword,
} from './vault'
import { IncorrectPasswordError } from './passwordErrors'
import { getVaultSession, handleSessionExpired, lockVaultKeys, onLateSession } from './session'
import { clearCachedKeyring, readCachedKeyring } from './keyringCache'
import { readStoredMetadata } from './storedMetadata'
import { configureVaultHost } from './vaultHost'
import { Keyring, StaleKeyringError } from './Keyring'
import { vaultKeys } from './VaultKeyState'
import { getSessionExpiredHandler } from './runtime'
import { getVaultStorageNames } from '../shared/storageNames'
import { deleteStoredSessionToken } from '../shared/workerAuthStore'
import { deriveLegacyKey } from '../../test/deriveLegacyKey'
import { reencryptPendingKey } from './reencryptPending'

import { updateKeyring, getKeyring, getSecurityParams, getSession } from './AccountClient'
import * as accountClientModule from './AccountClient'
import * as workerAuthStoreModule from '../shared/workerAuthStore'
import { spyOnExports } from '../../test/moduleMocks'

const SALT = 'c2FsdDEyMw=='

const { keyring } = vaultKeys

beforeEach(() => {
  spyOnExports(accountClientModule, {
    getSession: vi.fn().mockResolvedValue('mock-session'),
    createAccount: vi.fn(),
    getSecurityParams: vi.fn(),
    getKeyring: vi.fn().mockResolvedValue({}),
    updateKeyring: vi.fn().mockResolvedValue(undefined),
    changePassword: vi.fn().mockResolvedValue(undefined),
  })
  spyOnExports(workerAuthStoreModule, {
    deleteStoredSessionToken: vi.fn(),
  })
})

describe('Vault Keyring Integration', () => {
  beforeEach(async () => {
    localStorage.clear()
    configureVaultHost({ deriveLegacyKey })
    await clearVaultDeviceData()
    vi.clearAllMocks()
  })

  it('initializes vault and saves only account to localStorage, exporting keyring separately', async () => {
    const hash = await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })
    expect(hash).toBeDefined()
    expect(hasVaultKey('1')).toBe(true)

    await storeVault('test-account')

    const stored = localStorage.getItem(getVaultStorageNames().vaultMetadataKey)
    expect(stored).toBeDefined()

    const parsed = JSON.parse(stored!)
    expect(parsed.account).toBe('test-account')
    expect(parsed.key).toBeUndefined()
    expect(parsed.authToken).toBeUndefined()

    // Test exportKeyringData
    const exported = await exportKeyringData()
    const keyData = JSON.parse(exported)
    expect(keyData.activeVersion).toBe('1')
    expect(keyData['1']).toBeDefined()
  })

  it('restores only the account from localStorage, without loading keys', async () => {
    await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })
    await storeVault('test-account')

    // Clear memory keyring
    await clearVaultDeviceData()

    // Restore account only
    localStorage.setItem(getVaultStorageNames().vaultMetadataKey, JSON.stringify({ account: 'test-account' }))

    expect(readStoredMetadata()?.account).toBe('test-account')

    // keyring should be empty
    expect(hasVaultKey('1')).toBe(false)
  })

  it('loads worker vault using exported keyring', async () => {
    await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    const exported = await exportKeyringData()

    const workerKeyring = new Keyring()
    await workerKeyring.load(exported)

    expect(workerKeyring['getKey']('1')).toBeDefined()
    expect(workerKeyring['getKey']()).toBeDefined()
    const encrypted = await keyring.encrypt('hello worker')
    await expect(workerKeyring.decrypt(encrypted)).resolves.toBe('hello worker')
  })

  it('automatically tags encrypted string with kver and decrypts correctly', async () => {
    await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    const enc = await keyring.encrypt('hello keyring')
    expect(enc.kver).toBe('1')

    const dec = await keyring.decrypt(enc)
    expect(dec).toBe('hello keyring')
  })

  it('gracefully falls back to version 1 when decrypting legacy data lacking kver', async () => {
    await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    const enc = await keyring.encrypt('legacy data')
    // Strip kver to simulate legacy unversioned data
    delete enc.kver

    const dec = await keyring.decrypt(enc)
    expect(dec).toBe('legacy data')
  })

  it('rotates vault key, updates activeKeyVersion, and encrypts/decrypts with new active key version', async () => {
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    const enc1 = await keyring.encrypt('data 1')
    expect(enc1.kver).toBe('1')

    await rotateVaultKey('test-account')

    const enc2 = await keyring.encrypt('data 2')
    expect(enc2.kver).toBe('2')

    // Both should decrypt correctly
    expect(await keyring.decrypt(enc1)).toBe('data 1')
    expect(await keyring.decrypt(enc2)).toBe('data 2')
  })

  it('refuses to rotate without a session, so the new key cannot stay on this device only', async () => {
    await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })
    await storeVault('test-account')
    const cachedBefore = readCachedKeyring()

    await expect(rotateVaultKey('test-account')).rejects.toThrow('Key rotation needs a connection to the server')

    expect(hasVaultKey('2')).toBe(false)
    expect((await keyring.encrypt('still on version 1')).kver).toBe('1')
    expect(readCachedKeyring()).toBe(cachedBefore)
    expect(updateKeyring).not.toHaveBeenCalled()
  })

  it('rolls back local keyring and activeKeyVersion when keyring upload fails during rotation', async () => {
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    expect(hasVaultKey('1')).toBe(true)
    expect(hasVaultKey('2')).toBe(false)

    const cachedBefore = readCachedKeyring()
    expect(cachedBefore).not.toBeNull()

    vi.mocked(updateKeyring).mockRejectedValueOnce(new Error('Network offline'))

    await expect(rotateVaultKey('test-account')).rejects.toThrow(
      'Key rotation failed: keyring upload unsuccessful. Local state rolled back. Cause: Network offline'
    )

    // Keyring must be rolled back to version 1
    expect(hasVaultKey('1')).toBe(true)
    expect(hasVaultKey('2')).toBe(false)

    // Keyring data activeVersion must be rolled back to 1
    const exported = await exportKeyringData()
    const parsed = JSON.parse(exported)
    expect(parsed.activeVersion).toBe('1')
    expect(parsed['2']).toBeUndefined()

    // Subsequent encryption should still use key version 1
    const enc = await keyring.encrypt('still on version 1')
    expect(enc.kver).toBe('1')

    // LocalStorage cached keyring must NOT have been updated with the uncommitted key
    expect(readCachedKeyring()).toBe(cachedBefore)
  })

  it('does not encrypt with uncommitted key during rotation network call, and activates only after upload succeeds', async () => {
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    expect(hasVaultKey('1')).toBe(true)
    expect(hasVaultKey('2')).toBe(false)

    let concurrentEncryptionKver: string | undefined
    let hasKey2DuringUpload: boolean | undefined

    vi.mocked(updateKeyring).mockImplementationOnce(async () => {
      // Simulate concurrent encryption while the keyring is being uploaded to the server
      const midFlightEnc = await keyring.encrypt('encrypted during upload')
      concurrentEncryptionKver = midFlightEnc.kver
      hasKey2DuringUpload = hasVaultKey('2')
    })

    await rotateVaultKey('test-account')

    // During network call: key 2 was in keyring for decryption, but activeKeyVersion was still 1
    expect(hasKey2DuringUpload).toBe(true)
    expect(concurrentEncryptionKver).toBe('1')

    // After rotation completes: activeKeyVersion is 2
    const postRotationEnc = await keyring.encrypt('encrypted after rotation')
    expect(postRotationEnc.kver).toBe('2')
  })

  it('locks vault keys without clearing stored metadata and clears active session token', async () => {
    await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })
    await storeVault('test-account')

    await lockVaultKeys()

    // keyring should be cleared
    expect(hasVaultKey('1')).toBe(false)

    // stored metadata should still exist
    const stored = localStorage.getItem(getVaultStorageNames().vaultMetadataKey)
    expect(stored).toBeDefined()
    expect(JSON.parse(stored!).account).toBe('test-account')

    // and a session token an earlier build stored is deleted
    expect(deleteStoredSessionToken).toHaveBeenCalled()
  })

  it('removes the session expired handler when locking', async () => {
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })
    expect(getSessionExpiredHandler()).not.toBeNull()

    await lockVaultKeys()

    expect(getSessionExpiredHandler()).toBeNull()
  })

  it('handleSessionExpired silently re-establishes session when account and keyHash are available', async () => {
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    vi.mocked(getSession).mockClear()
    vi.mocked(getSession).mockResolvedValueOnce('new-mock-session')

    await handleSessionExpired()

    expect(getSession).toHaveBeenCalledWith('test-account', expect.any(String), expect.any(String))
    expect(hasVaultKey('1')).toBe(true)
  })

  it('sends the same device token at each login with the same password, and a new one with another', async () => {
    const login = (password: string) => loginVault({ account: 'test-account', password, salt: SALT, saltVersion: 1, iterations: 1000 })
    const lastDeviceToken = () => vi.mocked(getSession).mock.calls.at(-1)?.[2]

    await login('password123')
    const first = lastDeviceToken()
    await lockVaultKeys()
    await login('password123')
    expect(first).toBeTypeOf('string')
    expect(lastDeviceToken()).toBe(first)

    // A wrong password can't open the stored token, so it never goes with one
    await lockVaultKeys()
    vi.mocked(getSession).mockRejectedValueOnce(new Error('UNAUTHORIZED'))
    await login('wrong-password').catch(() => undefined)
    expect(lastDeviceToken()).not.toBe(first)

    // And a failed login doesn't replace the stored token
    await lockVaultKeys()
    await login('password123')
    expect(lastDeviceToken()).toBe(first)
  })

  it('forgets the device token when the device data is cleared', async () => {
    await loginVault({ account: 'test-account', password: 'password123', salt: SALT, saltVersion: 1, iterations: 1000 })
    expect(localStorage.getItem(getVaultStorageNames().loginDeviceKey)).toBeTruthy()

    await clearVaultDeviceData('test-account')

    expect(localStorage.getItem(getVaultStorageNames().loginDeviceKey)).toBeNull()
  })

  it('forgets an interrupted re-encryption for the account when the device data is cleared', async () => {
    localStorage.setItem(reencryptPendingKey('test-account'), 'true')
    localStorage.setItem(reencryptPendingKey('other-account'), 'true')

    await clearVaultDeviceData('test-account')

    expect(localStorage.getItem(reencryptPendingKey('test-account'))).toBeNull()
    expect(localStorage.getItem(reencryptPendingKey('other-account'))).toBe('true')
  })

  it('handleSessionExpired reports a lost session without locking vault when silent re-establishment fails', async () => {
    const onSessionLost = vi.fn()
    configureVaultHost({ onSessionLost, deriveLegacyKey })
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    vi.mocked(getSession).mockRejectedValueOnce(new Error('Session rejected'))

    await expect(handleSessionExpired()).resolves.toBe('lost')

    // keyring should NOT be cleared - local operations continue
    expect(hasVaultKey('1')).toBe(true)

    // the host is told so it can pause sync and warn the user
    expect(onSessionLost).toHaveBeenCalledWith(expect.stringContaining('Sync paused'))

    // stored metadata MUST NOT be wiped
    const stored = localStorage.getItem(getVaultStorageNames().vaultMetadataKey)
    expect(stored).toBeDefined()
    expect(JSON.parse(stored!).account).toBe('test-account')

    configureVaultHost({ deriveLegacyKey })
  })

  it.each([
    ['the network fails', new TypeError('Failed to fetch')],
    ['the server is failing', { data: { httpStatus: 503 }, message: 'Service Unavailable' }],
    ['the server is rate limiting', { data: { httpStatus: 429 }, message: 'Too many requests' }],
  ])('handleSessionExpired keeps the session when %s', async (_, error) => {
    const onSessionLost = vi.fn()
    configureVaultHost({ onSessionLost, deriveLegacyKey })
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })
    const session = getVaultSession()

    vi.mocked(getSession).mockRejectedValueOnce(error)

    await expect(handleSessionExpired()).resolves.toBe('unreachable')

    // The server said nothing about the session, so the user has nothing to do
    expect(onSessionLost).not.toHaveBeenCalled()
    expect(getVaultSession()).toBe(session)

    configureVaultHost({ deriveLegacyKey })
  })

  it('handleSessionExpired makes one attempt for concurrent calls', async () => {
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    vi.mocked(getSession).mockClear()
    vi.mocked(getSession).mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve('new-session'), 20))
    )

    const p1 = handleSessionExpired()
    const p2 = handleSessionExpired()
    const p3 = handleSessionExpired()

    await Promise.all([p1, p2, p3])
    expect(getSession).toHaveBeenCalledTimes(1)
  })

  it('succeeds and preserves local keys when getKeyring fails on network error during loginVault', async () => {
    vi.mocked(getKeyring).mockRejectedValueOnce(new Error('Network offline'))

    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    // Keyring and vault state should be preserved
    expect(hasVaultKey('1')).toBe(true)
    // Stored metadata should be written
    const stored = localStorage.getItem(getVaultStorageNames().vaultMetadataKey)
    expect(stored).toBeDefined()
    expect(JSON.parse(stored!).account).toBe('test-account')
  })

  it('succeeds and preserves local keys when storeVault fails during loginVault for new account', async () => {
    vi.mocked(getKeyring).mockResolvedValueOnce({})
    vi.mocked(updateKeyring).mockRejectedValueOnce(new Error('Network error on seed'))

    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    // Keyring and vault state should be preserved
    expect(hasVaultKey('1')).toBe(true)
    // Stored metadata should be written
    const stored = localStorage.getItem(getVaultStorageNames().vaultMetadataKey)
    expect(stored).toBeDefined()
    expect(JSON.parse(stored!).account).toBe('test-account')
  })

  it('throws and clears local keys when decryption of retrieved keyring fails during loginVault', async () => {
    vi.mocked(getKeyring).mockResolvedValueOnce({
      keyring: JSON.stringify({
        iv: 'invalid-iv',
        cipher: 'invalid-cipher',
      }),
    })

    await expect(
      loginVault({
        account: 'test-account',
        password: 'password123',
        salt: SALT,
        saltVersion: 1,
        iterations: 1000,
      })
    ).rejects.toThrow(/Failed to decrypt keyring from server during login/)

    // Keyring and vault state should be wiped/cleared on decryption failure
    expect(hasVaultKey('1')).toBe(false)
  })

  it('persists encrypted keyring in local cache and clears it on clearVaultDeviceData', async () => {
    await initialiseVault({
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })
    await storeVault('test-account')

    const cached = readCachedKeyring()
    expect(cached).toBeDefined()
    expect(localStorage.getItem(getVaultStorageNames().keyringCacheKey)).toBeDefined()

    await clearVaultDeviceData()
    expect(readCachedKeyring()).toBeNull()
    expect(localStorage.getItem(getVaultStorageNames().keyringCacheKey)).toBeNull()
  })

  it('throws when password cannot be verified (no cached keyring and server session fails)', async () => {
    vi.mocked(getSession).mockRejectedValueOnce(new Error('Invalid auth token'))

    await expect(
      loginVault({
        account: 'test-account',
        password: 'wrong-password',
        salt: SALT,
        saltVersion: 1,
        iterations: 1000,
      })
    ).rejects.toThrow(/Incorrect account ID or password/)

    expect(hasVaultKey('1')).toBe(false)
  })

  it('succeeds offline when cached keyring decryption validates the password', async () => {
    // First, login normally to seed the keyring cache
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    const cachedKeyring = readCachedKeyring()
    expect(cachedKeyring).toBeDefined()

    // Clear memory keyring state, simulate offline
    await clearVaultDeviceData()
    // Restore the cached keyring
    localStorage.setItem(getVaultStorageNames().keyringCacheKey, cachedKeyring!)

    vi.mocked(getSession).mockRejectedValueOnce(new Error('Network offline'))
    vi.mocked(getKeyring).mockRejectedValueOnce(new Error('Network offline'))

    // Should succeed with correct password and cached keyring
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    expect(hasVaultKey('1')).toBe(true)
  })

  describe('with a slow server', () => {
    const loginParams = {
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    }
    let respond: (session: string) => void

    beforeEach(async () => {
      // Drop responses queued by earlier tests that didn't use them
      vi.mocked(getSession).mockReset().mockResolvedValue('mock-session')
      vi.mocked(getKeyring).mockReset().mockResolvedValue({})

      // Log in once to seed the keyring cache, then forget the keys
      await loginVault(loginParams)
      const cachedKeyring = readCachedKeyring()!
      await clearVaultDeviceData()
      localStorage.setItem(getVaultStorageNames().keyringCacheKey, cachedKeyring)

      vi.mocked(getSession).mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
      vi.useFakeTimers({ toFake: ['setTimeout'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    /** Runs timers until the promise settles, letting real crypto work progress in between */
    async function settle<T>(promise: Promise<T>): Promise<T> {
      let done = false
      promise.finally(() => { done = true }).catch(() => undefined)
      while (!done) {
        await new Promise(resolve => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(500)
      }
      return promise
    }

    it('unlocks with the cached keyring and finishes the session in the background', async () => {
      let notified: () => void = () => {}
      const lateSession = new Promise<void>(resolve => { notified = resolve })
      const stopListening = onLateSession(() => notified())

      await settle(loginVault(loginParams))
      expect(hasVaultKey('1')).toBe(true)
      expect(getVaultSession()).toBe('')

      respond('late-session')
      await settle(lateSession)
      expect(getVaultSession()).toBe('late-session')
      stopListening()
    })

    it('does not restore a session that arrives after locking', async () => {
      const lateSession = vi.fn()
      const stopListening = onLateSession(lateSession)

      await settle(loginVault(loginParams))
      await lockVaultKeys()

      respond('late-session')
      await new Promise(resolve => setImmediate(resolve))
      expect(getVaultSession()).toBe('')
      expect(lateSession).not.toHaveBeenCalled()
      stopListening()
    })
  })

  describe('a keyring that loads after the vault was locked', () => {
    const login = (account: string, password: string) => (
      loginVault({ account, password, salt: SALT, saltVersion: 1, iterations: 1000 })
    )

    it('leaves the next login alone when the server answers late', async () => {
      await login('test-account', 'password123')
      const oldKeyring = readCachedKeyring()!
      const response = Promise.withResolvers<{ keyring: string }>()
      vi.mocked(getKeyring).mockReturnValueOnce(response.promise)
      const sync = syncKeyringFromServer('test-account')

      await lockVaultKeys()
      clearCachedKeyring()
      await login('other-account', 'other-password')
      const nextKeyring = readCachedKeyring()
      response.resolve({ keyring: oldKeyring })

      await expect(sync).resolves.toBe(false)
      expect(hasVaultKey('1')).toBe(true)
      expect(getVaultSession()).toBe('mock-session')
      expect(readCachedKeyring()).toBe(nextKeyring)
    })

    it('puts no keys back, and does not take the lock for a password change', async () => {
      await login('test-account', 'password123')
      const reload = reloadKeyringFromStorage()

      await lockVaultKeys()

      await expect(reload).resolves.toEqual({ success: false })
      expect(hasVaultKey('1')).toBe(false)
    })
  })

  it('throws offline when incorrect password fails cached keyring decryption and server session fails', async () => {
    // First, login normally to seed the keyring cache
    await loginVault({
      account: 'test-account',
      password: 'password123',
      salt: SALT,
      saltVersion: 1,
      iterations: 1000,
    })

    const cachedKeyring = readCachedKeyring()
    expect(cachedKeyring).toBeDefined()

    // Clear memory keyring state, simulate offline
    await clearVaultDeviceData()
    // Restore the cached keyring
    localStorage.setItem(getVaultStorageNames().keyringCacheKey, cachedKeyring!)

    vi.mocked(getSession).mockRejectedValueOnce(new Error('Network offline'))
    vi.mocked(getKeyring).mockRejectedValueOnce(new Error('Network offline'))

    // Should fail with incorrect password
    await expect(
      loginVault({
        account: 'test-account',
        password: 'wrong-password',
        salt: SALT,
        saltVersion: 1,
        iterations: 1000,
      })
    ).rejects.toThrow(/Incorrect account ID or password/)

    expect(hasVaultKey('1')).toBe(false)
  })

  it('keeps the cached keyring after a wrong password offline, so the right one still works', async () => {
    const loginParams = { account: 'test-account', salt: SALT, saltVersion: 1, iterations: 1000 }
    await loginVault({ ...loginParams, password: 'password123' })
    const cachedKeyring = readCachedKeyring()!
    await lockVaultKeys()

    vi.mocked(getSession).mockRejectedValue(new Error('Network offline'))
    vi.mocked(getKeyring).mockRejectedValue(new Error('Network offline'))
    await expect(loginVault({ ...loginParams, password: 'wrong-password' }))
      .rejects.toThrow(/Incorrect account ID or password/)
    expect(readCachedKeyring()).toBe(cachedKeyring)

    await loginVault({ ...loginParams, password: 'password123' })
    expect(hasVaultKey('1')).toBe(true)
  })

  describe('Cross-tab key version utilities & storage reload', () => {
    it('correctly reports hasVaultKey for existing and missing versions', async () => {
      await initialiseVault({ password: 'password123', salt: SALT, saltVersion: 1, iterations: 1000 })
      expect(hasVaultKey('1')).toBe(true)
      expect(hasVaultKey()).toBe(true)
      expect(hasVaultKey('2')).toBe(false)
      expect(hasVaultKey('99')).toBe(false)
    })

    it('reloadKeyringFromStorage successfully decrypts and returns keyringData', async () => {
      await loginVault({
        account: 'test-account',
        password: 'password123',
        salt: SALT,
        saltVersion: 1,
        iterations: 1000,
      })
      await storeVault('test-account')

      const result = await reloadKeyringFromStorage()
      expect(result.success).toBe(true)
      expect(result.passwordChanged).toBeUndefined()
      expect(result.keyringData).toBeDefined()
    })

    it('reloadKeyringFromStorage detects passwordChanged when cached keyring cannot be decrypted', async () => {
      await loginVault({
        account: 'test-account',
        password: 'password123',
        salt: SALT,
        saltVersion: 1,
        iterations: 1000,
      })

      // Corrupt the cached keyring
      localStorage.setItem(getVaultStorageNames().keyringCacheKey, JSON.stringify({
        iv: 'invalid',
        cipher: 'invalid-cipher-data',
        kver: '1',
        version: '1.0',
      }))

      const result = await reloadKeyringFromStorage()
      expect(result.success).toBe(false)
      expect(result.passwordChanged).toBe(true)
    })
  })

  describe('a server that replays an older keyring', () => {
    const ACCOUNT = 'test-account'
    const login = () => loginVault({ account: ACCOUNT, password: 'password123', salt: SALT, saltVersion: 1, iterations: 1000 })

    /** Logs in a PBKDF2 account, rotates once, and returns the keyring the server held before the rotation */
    async function rotateKeepingOldKeyring(): Promise<string> {
      await login()
      const oldKeyring = vi.mocked(updateKeyring).mock.calls[0][0].keyring
      await rotateVaultKey(ACCOUNT)
      expect(keyring.activeVersion).toBe('2')
      vi.mocked(getKeyring).mockResolvedValue({ keyring: oldKeyring })
      return oldKeyring
    }

    it('keeps the rotated key active and encrypts with it', async () => {
      await rotateKeepingOldKeyring()

      await syncKeyringFromServer(ACCOUNT)

      expect(keyring.activeVersion).toBe('2')
      expect((await keyring.encryptBytes(new Uint8Array([1]), 'item-1')).kver).toBe('2')
      expect(JSON.parse(await exportKeyringData()).activeVersion).toBe('2')
    })

    it('keeps the rotated keyring in the cache, so the next login still has the new key', async () => {
      const oldKeyring = await rotateKeepingOldKeyring()

      await syncKeyringFromServer(ACCOUNT)
      expect(readCachedKeyring()).not.toBe(oldKeyring)

      await lockVaultKeys()
      await login()

      expect(hasVaultKey('2')).toBe(true)
      expect(keyring.activeVersion).toBe('2')
    })

    it('refuses to encrypt with the password-derived key when the cache is gone but the device remembers v2', async () => {
      await rotateKeepingOldKeyring()
      expect(readStoredMetadata()?.keyVersion).toBe('2')

      await lockVaultKeys()
      clearCachedKeyring()
      await login()

      expect(keyring.activeVersion).toBe('1')
      expect(keyring.isStale).toBe(true)
      await expect(keyring.encryptBytes(new Uint8Array([1]), 'item-1')).rejects.toBeInstanceOf(StaleKeyringError)
      await expect(rotateVaultKey(ACCOUNT)).rejects.toThrow(/needs key version 2/)

      const worker = new Keyring()
      await worker.load(await exportKeyringData())
      await expect(worker.encryptBytes(new Uint8Array([1]), 'item-1')).rejects.toBeInstanceOf(StaleKeyringError)
    })
  })
})

describe('confirmAccountPassword', () => {
  beforeEach(async () => {
    localStorage.clear()
    configureVaultHost({ deriveLegacyKey })
    await clearVaultDeviceData()
    vi.clearAllMocks()
    vi.mocked(getSecurityParams).mockResolvedValue({ salt: SALT, saltVersion: 1, iterations: 1000, dataVersion: 0 })
  })

  it("returns the auth token for the unlocked account's password", async () => {
    const hash = await initialiseVault({ password: 'password123', salt: SALT, saltVersion: 1, iterations: 1000 })

    await expect(confirmAccountPassword('test-account', 'password123')).resolves.toBe(hash)
    expect(getSecurityParams).toHaveBeenCalledWith('test-account')
  })

  it('rejects another password without asking the server to check it', async () => {
    await initialiseVault({ password: 'password123', salt: SALT, saltVersion: 1, iterations: 1000 })

    await expect(confirmAccountPassword('test-account', 'wrong-password'))
      .rejects.toBeInstanceOf(IncorrectPasswordError)
  })
})
