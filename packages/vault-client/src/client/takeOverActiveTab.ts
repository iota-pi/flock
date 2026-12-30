import { ActiveTabTakenError, activeTabLockName, hasWebLocks } from '../shared/activeTab'
import { delay } from '../utils/abort'
import { createLogger } from '../utils/logger'

const log = createLogger('takeOverActiveTab')

export interface TakeOverOptions {
  /** How long to wait for the lock to come free */
  timeoutMs?: number
  pollMs?: number
}

const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_POLL_MS = 50

/**
 * Makes this tab the account's active tab: steals the active-tab lock, which displaces the tab that
 * holds it (its engine stops), and waits until nothing holds it, so this tab's engine can take it.
 * A frozen holder has already lost the lock to the steal, so this doesn't wait for it to thaw.
 */
export async function takeOverActiveTab(accountId: string, options: TakeOverOptions = {}): Promise<void> {
  if (!hasWebLocks()) return
  // Released as soon as it's granted: the steal only has to take the lock from its holder
  await navigator.locks.request(activeTabLockName(accountId), { steal: true }, async () => {})
  if (!await waitUntilFree(accountId, options)) {
    log.warn('The active-tab lock is still held after taking over')
  }
}

/**
 * Waits until no tab holds the account's active-tab lock, without taking it from one that does. This
 * tab's last worker may still be letting go of it. Throws `ActiveTabTakenError` if it stays held, so
 * another tab has the account.
 */
export async function waitForActiveTab(accountId: string, options: TakeOverOptions = {}): Promise<void> {
  if (!hasWebLocks()) return
  if (!await waitUntilFree(accountId, options)) throw new ActiveTabTakenError()
}

/** Whether the lock came free in time. Where the browser can't say, the engine finds out as it takes the lock. */
async function waitUntilFree(accountId: string, options: TakeOverOptions): Promise<boolean> {
  if (typeof navigator.locks.query !== 'function') return true
  const name = activeTabLockName(accountId)
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  for (;;) {
    const { held = [] } = await navigator.locks.query()
    if (!held.some(lock => lock.name === name)) return true
    if (Date.now() >= deadline) return false
    await delay(options.pollMs ?? DEFAULT_POLL_MS)
  }
}
