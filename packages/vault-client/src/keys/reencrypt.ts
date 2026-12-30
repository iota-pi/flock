import { rotateVaultKey, exportKeyringData, getActiveKeyVersion, reloadKeyringFromStorage } from './vault'
import { createLogger } from '../utils/logger'
import type { ReencryptCallOptions, ReencryptResult, ReencryptScope } from '../shared/types'
import { isReencryptionPending, reencryptPendingKey } from './reencryptPending'

const log = createLogger('reencrypt')

type ProgressListener = (done: number, total: number) => void

/** The parts of the sync bridge that re-encryption drives */
export interface ReencryptionTarget {
  updateVaultKey(vaultKey: string): Promise<void>
  reencryptAllItems(onProgress: ProgressListener, options: ReencryptCallOptions & ReencryptScope): Promise<ReencryptResult>
  /** Catches the device up as a re-encryption does first, without rewriting anything. Rejects if it can't. */
  prepareReencryption(options?: ReencryptCallOptions): Promise<void>
}

/**
 * Rotates to a new random data key and re-encrypts every item with it. It first has the worker catch
 * up, so that a device that can't (another tab is the account's active tab, or sync is failing) gives up
 * with nothing changed rather than leaving the key rotated and nothing rewritten.
 * If it fails once the key has rotated, `resumeReencryption` finishes it without rotating again.
 */
export async function reencryptAllItems(
  syncBridge: ReencryptionTarget,
  account: string,
  onProgress?: ProgressListener,
  options: ReencryptCallOptions = {},
): Promise<ReencryptResult> {
  await syncBridge.prepareReencryption(options)

  // Set before rotating, so a crash right after the server takes the new key still resumes
  const pendingKey = reencryptPendingKey(account)
  const wasPending = isReencryptionPending(account)
  localStorage.setItem(pendingKey, 'true')
  try {
    await rotateVaultKey(account)
  } catch (err) {
    // Nothing was rotated, so there is nothing to resume but an earlier run
    if (!wasPending) localStorage.removeItem(pendingKey)
    throw err
  }

  return resumeReencryption(syncBridge, account, onProgress, options)
}

/**
 * Re-encrypts what the server still has under a key older than the active one, without rotating. The
 * server's manifest says which items those are, so this starts, resumes and retries a re-encryption alike.
 */
export async function resumeReencryption(
  syncBridge: ReencryptionTarget,
  account: string,
  onProgress: ProgressListener = () => {},
  options: ReencryptCallOptions = {},
): Promise<ReencryptResult> {
  const pendingKey = reencryptPendingKey(account)
  // Again after a rotation, as an earlier run finishing during it may have cleared the mark
  localStorage.setItem(pendingKey, 'true')

  // Another tab may have rotated the key. With an older version, this would find nothing to do and clear the mark.
  if ((await reloadKeyringFromStorage()).passwordChanged) {
    throw new Error('The password was changed in another tab')
  }
  const belowKeyVersion = getActiveKeyVersion()
  const keyring = await exportKeyringData()
  if (!keyring) {
    throw new Error('Keyring not found in memory')
  }
  // The interrupted run may have stopped before the worker got the new key
  await syncBridge.updateVaultKey(keyring)

  const result = await syncBridge.reencryptAllItems(onProgress, { ...options, belowKeyVersion })

  // A rotation since then has its own items to re-encrypt, and still needs the mark
  if (getActiveKeyVersion() === belowKeyVersion) {
    localStorage.removeItem(pendingKey)
  }
  return result
}

/**
 * Resumes a re-encryption this device started and didn't finish. Only the mark it left says so:
 * accounts moved off key v1 (`rotateOffKeyV1`) also have items under an older key, which stay as they are.
 */
export async function resumePendingReencryption(syncBridge: ReencryptionTarget, account: string): Promise<void> {
  if (!isReencryptionPending(account)) return
  log.info(`Resuming interrupted re-encryption for ${account}...`)
  try {
    await resumeReencryption(syncBridge, account)
    log.info(`Resumed re-encryption completed successfully.`)
  } catch (err) {
    log.error(`Failed to resume re-encryption:`, err)
  }
}
