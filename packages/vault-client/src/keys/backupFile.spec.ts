import { BackupPasswordRequiredError, createBackupFile, InvalidBackupFileError, openBackupFile } from './backupFile'
import * as accountClientModule from './AccountClient'
import { deriveVaultKey, generateSalt, generateVaultKey, UnsupportedKeyDerivationError } from './crypto'
import type { KdfParams } from './kdf'
import { IncorrectPasswordError } from './passwordErrors'
import { setApiAuthToken } from './runtime'
import { vaultKeys } from './VaultKeyState'

const KDF: KdfParams = { algorithm: 'argon2id', memoryKiB: 8, passes: 1, parallelism: 1 }
const PAYLOAD = { version: 2, documents: { item: 'doc' } }

/** Unlocks an account with its own random data key, as a login does. Returns its parameters. */
async function unlock(password: string, kver = '2') {
  const params = { salt: generateSalt(), saltVersion: 1, kdf: KDF }
  vaultKeys.clear()
  vaultKeys.setMasterKey(await deriveVaultKey({ password, ...params }), false, params)
  vaultKeys.keyring.replace(new Map([[kver, await generateVaultKey()]]), kver)
  return params
}

describe('backup files', () => {
  afterEach(() => {
    vaultKeys.clear()
    setApiAuthToken('')
  })

  /** As written to disk and read back */
  async function exportFile() {
    return JSON.parse(JSON.stringify(await createBackupFile('acct', PAYLOAD)))
  }

  it('opens without a password in the account that made it, even after a password change', async () => {
    await unlock('old password')
    const file = await exportFile()
    expect(await openBackupFile(file)).toEqual(PAYLOAD)

    const params = { salt: generateSalt(), saltVersion: 1, kdf: KDF }
    vaultKeys.rewrapMasterKey(await deriveVaultKey({ password: 'new password', ...params }), params)
    expect(await openBackupFile(file)).toEqual(PAYLOAD)
  })

  it('opens in another account with the password of the one that made it', async () => {
    await unlock('old password')
    const file = await exportFile()
    await unlock('another password')

    await expect(openBackupFile(file)).rejects.toThrow(BackupPasswordRequiredError)
    await expect(openBackupFile(file, 'another password')).rejects.toThrow(IncorrectPasswordError)
    expect(await openBackupFile(file, 'old password')).toEqual(PAYLOAD)
  })

  it('takes the password current when it was made', async () => {
    await unlock('old password')
    const params = { salt: generateSalt(), saltVersion: 1, kdf: KDF }
    vaultKeys.rewrapMasterKey(await deriveVaultKey({ password: 'new password', ...params }), params)
    const file = await exportFile()
    await unlock('another password')

    await expect(openBackupFile(file, 'old password')).rejects.toThrow(IncorrectPasswordError)
    expect(await openBackupFile(file, 'new password')).toEqual(PAYLOAD)
  })

  it('does not mark the keyring stale when the file names a newer key version', async () => {
    await unlock('old password', '9')
    const file = await exportFile()
    const accountOnly = await vaultKeys.keyring.encrypt(JSON.stringify(PAYLOAD))
    await unlock('another password')

    await openBackupFile(file, 'old password')
    await expect(openBackupFile(accountOnly)).rejects.toThrow()
    expect(vaultKeys.keyring.isStale).toBe(false)
  })

  it('still opens a file from before backups were portable, in its own account only', async () => {
    await unlock('old password')
    const file = await vaultKeys.keyring.encrypt(JSON.stringify(PAYLOAD))
    expect(await openBackupFile(file)).toEqual(PAYLOAD)

    await unlock('another password')
    await expect(openBackupFile(file, 'old password')).rejects.toThrow("This account's keys don't open the backup")
  })

  it('gets missing parameters from the server, and fails without them', async () => {
    const params = await unlock('old password')
    vaultKeys.keyDerivation = null
    await expect(createBackupFile('acct', PAYLOAD)).rejects.toThrow('how the account\'s key is derived')

    setApiAuthToken('session')
    vi.spyOn(accountClientModule, 'getSecurityParams').mockResolvedValue({ ...params, dataVersion: 0 })
    const file = await exportFile()
    await unlock('another password')
    expect(await openBackupFile(file, 'old password')).toEqual(PAYLOAD)
  })

  it('refuses files that are not backups, or that ask for too much work', async () => {
    await unlock('old password')
    const file = await exportFile()
    await unlock('another password')

    await expect(openBackupFile({ hello: 'world' })).rejects.toThrow(InvalidBackupFileError)
    await expect(openBackupFile({ ...file, version: 2 })).rejects.toThrow(InvalidBackupFileError)
    file.passwordKey.kdf.memoryKiB = 4 * 1024 * 1024
    await expect(openBackupFile(file, 'old password')).rejects.toThrow(UnsupportedKeyDerivationError)
  })
})
