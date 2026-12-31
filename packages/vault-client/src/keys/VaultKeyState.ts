import { decryptWithKey, type CryptoResult } from './crypto'
import { importKeyring, Keyring, VaultNotInitializedError } from './Keyring'
import type { KeyDerivationParams } from './storedMetadata'

/** This realm's keys (its session token lives in `runtime.ts`). The sync worker keeps its own `Keyring`, loaded from `exportKeyringData`. */
class VaultKeyState {
  readonly keyring = new Keyring()
  /** The password-derived key that wraps the keyring, which is set whenever the keyring has keys */
  private masterKey: CryptoKey | null = null
  /** Whether the master key came from PBKDF2. On those accounts it is also data key v1 (see `initialiseVault`). */
  masterKeyIsLegacy = false
  /**
   * How the master key was derived, when this realm knows. Kept with the key because the stored metadata
   * can already describe another tab's new password.
   */
  keyDerivation: KeyDerivationParams | null = null
  keyHash = ''
  activeAccount = ''
  /** Bumped whenever the keys are forgotten, so a request that finishes after locking can't restore a session */
  private generation = 0

  get currentGeneration(): number {
    return this.generation
  }

  /** Whether the keys haven't been forgotten since `generation` was read */
  isCurrent(generation: number): boolean {
    return generation === this.generation
  }

  requireMasterKey(): CryptoKey {
    if (!this.masterKey) {
      throw new VaultNotInitializedError()
    }
    return this.masterKey
  }

  /** Sets the master key, and on PBKDF2 accounts its role as data key v1 */
  setMasterKey(key: CryptoKey, isLegacy: boolean, keyDerivation: KeyDerivationParams | null) {
    this.masterKey = key
    this.keyDerivation = keyDerivation
    this.masterKeyIsLegacy = isLegacy
    if (isLegacy) {
      this.keyring.replace(new Map([['1', key]]), '1')
      this.keyring.forgetVersionHistory()
    } else {
      this.keyring.clear()
    }
  }

  /** Replaces the master key that wraps the keyring, keeping every data key */
  rewrapMasterKey(key: CryptoKey, keyDerivation: KeyDerivationParams) {
    this.masterKey = key
    this.keyDerivation = keyDerivation
    this.masterKeyIsLegacy = false
  }

  /**
   * Merges the keys of a keyring wrapped with the master key into this one. Returns whether it was
   * stale: older than the keys already loaded, which it never replaces (see `Keyring.merge`). Throws
   * if the keys are forgotten meanwhile, so that locking can't be undone.
   */
  async loadEncryptedKeyring(encryptedKeyringStr: string): Promise<{ stale: boolean }> {
    const { generation } = this
    const encryptedKeyring = JSON.parse(encryptedKeyringStr) as CryptoResult
    const plaintext = await decryptWithKey(this.requireMasterKey(), encryptedKeyring)
    const keyringData = JSON.parse(plaintext)
    if (keyringData && typeof keyringData === 'object' && keyringData.activeVersion) {
      const { keys, activeVersion } = await importKeyring(keyringData)
      if (!this.isCurrent(generation)) {
        throw new VaultNotInitializedError()
      }
      return this.keyring.merge(keys, activeVersion)
    }
    return { stale: false }
  }

  /** Forgets every key */
  clear() {
    this.generation += 1
    this.keyring.clear()
    this.masterKey = null
    this.masterKeyIsLegacy = false
    this.keyDerivation = null
    this.keyHash = ''
    this.activeAccount = ''
  }
}

export const vaultKeys = new VaultKeyState()
