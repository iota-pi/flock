import { CryptoResultSchema, KdfParamsSchema } from '@vault/shared'
import { z } from 'zod'
import { hasApiAuthToken } from './runtime'
import { getSecurityParams } from './AccountClient'
import {
  decryptWithKey,
  deriveVaultKey,
  encryptWithKey,
  exportVaultKey,
  generateVaultKey,
  importVaultKey,
  type CryptoResult,
} from './crypto'
import { IncorrectPasswordError } from './passwordErrors'
import type { KeyDerivationParams } from './storedMetadata'
import { vaultKeys } from './VaultKeyState'

const PORTABLE_BACKUP_FORMAT = 'vault-backup'

/**
 * A backup that any account can open. Its contents are encrypted with a random key of its own, which is
 * stored twice: wrapped with the account's data key, so the same account opens it without being asked
 * for anything, and wrapped with the master key, so whoever knows the password the account had at the
 * time can open it from anywhere (see "Backup files" in docs/local-encryption.md).
 */
const PortableBackupSchema = z.object({
  format: z.literal(PORTABLE_BACKUP_FORMAT),
  version: z.literal(1),
  accountKey: CryptoResultSchema,
  passwordKey: CryptoResultSchema.extend({
    salt: z.string().min(1),
    saltVersion: z.number().int(),
    kdf: KdfParamsSchema,
  }),
  data: CryptoResultSchema,
})
export type PortableBackup = z.infer<typeof PortableBackupSchema>

/** The file isn't a backup, or is in a format this build doesn't know */
export class InvalidBackupFileError extends Error {
  constructor() {
    super('Not a backup file this app can read')
    this.name = 'InvalidBackupFileError'
  }
}

/** This account's keys don't open the backup, but the password of the account that made it would */
export class BackupPasswordRequiredError extends Error {
  constructor() {
    super('This backup needs the password of the account that made it')
    this.name = 'BackupPasswordRequiredError'
  }
}

/**
 * The parameters the master key in memory was derived with. A biometric unlock may not have them on the
 * device, in which case the server does: it accepted this master key when it gave out the session.
 */
async function masterKeyParams(account: string): Promise<Required<Omit<KeyDerivationParams, 'iterations'>>> {
  let params = vaultKeys.keyDerivation
  if (!params?.kdf && hasApiAuthToken()) params = await getSecurityParams(account)
  const { salt, saltVersion, kdf } = params ?? {}
  if (!salt || saltVersion === undefined || !kdf) {
    throw new Error("Could not find how the account's key is derived, so the backup couldn't be opened later")
  }
  return { salt, saltVersion, kdf }
}

/** Encrypts `payload` as a backup file for the unlocked account */
export async function createBackupFile(account: string, payload: unknown): Promise<PortableBackup> {
  const { currentGeneration } = vaultKeys
  const masterKey = vaultKeys.requireMasterKey()
  const params = await masterKeyParams(account)
  const fileKey = await generateVaultKey()
  const rawFileKey = await exportVaultKey(fileKey)
  const passwordKey = { ...await encryptWithKey(masterKey, rawFileKey), ...params }
  const data = await encryptWithKey(fileKey, JSON.stringify(payload))
  const accountKey = await vaultKeys.keyring.encrypt(rawFileKey)
  if (!vaultKeys.isCurrent(currentGeneration)) {
    throw new Error('The vault was locked before the backup was finished')
  }
  return { format: PORTABLE_BACKUP_FORMAT, version: 1, accountKey, passwordKey, data }
}

/** Decrypts with this account's data keys, or returns null if they don't open it */
async function decryptWithAccountKeys(payload: CryptoResult): Promise<string | null> {
  // Another account's file can name a key version this account doesn't have. `Keyring.decrypt` would take
  // that as proof of a newer key, and leave this account's keyring marked stale.
  if (!vaultKeys.keyring.hasKey(payload.kver || '1')) return null
  try {
    return await vaultKeys.keyring.decrypt(payload)
  } catch {
    return null
  }
}

async function unwrapWithPassword(
  { salt, saltVersion, kdf, ...wrapped }: PortableBackup['passwordKey'],
  password: string,
): Promise<string> {
  const masterKey = await deriveVaultKey({ password, salt, saltVersion, kdf })
  try {
    return await decryptWithKey(masterKey, wrapped)
  } catch {
    throw new IncorrectPasswordError()
  }
}

/**
 * Decrypts a backup file, trying the unlocked account's keys before `password`. Throws
 * `BackupPasswordRequiredError` when it needs a password and none is given, and `IncorrectPasswordError`
 * when the one given is wrong. Files from before backups were portable open only with the keys of the
 * account that made them.
 */
export async function openBackupFile(file: unknown, password?: string): Promise<unknown> {
  const portable = PortableBackupSchema.safeParse(file)
  if (!portable.success) {
    const accountOnly = CryptoResultSchema.safeParse(file)
    if (!accountOnly.success) throw new InvalidBackupFileError()
    const plaintext = await decryptWithAccountKeys(accountOnly.data)
    if (plaintext === null) throw new Error("This account's keys don't open the backup")
    return JSON.parse(plaintext)
  }

  const { accountKey, passwordKey, data } = portable.data
  let rawFileKey = await decryptWithAccountKeys(accountKey)
  if (rawFileKey === null) {
    if (!password) throw new BackupPasswordRequiredError()
    rawFileKey = await unwrapWithPassword(passwordKey, password)
  }
  return JSON.parse(await decryptWithKey(await importVaultKey(rawFileKey), data))
}
