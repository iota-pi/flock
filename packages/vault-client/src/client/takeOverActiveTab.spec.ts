import { takeOverActiveTab, waitForActiveTab } from './takeOverActiveTab'
import { ActiveTabTakenError, activeTabLockName } from '../shared/activeTab'
import { installFakeLocks, type FakeLockManager } from '../../test/fakeLocks'

describe('takeOverActiveTab', () => {
  const accountId = 'account-1'
  const lockName = activeTabLockName(accountId)
  let locks: FakeLockManager
  let restore: () => void

  beforeEach(() => {
    ({ locks, restore } = installFakeLocks())
  })

  afterEach(() => {
    restore()
  })

  /** Holds the lock as another tab's engine would, until `release` */
  function holdLock(options: LockOptions = {}) {
    const hold = Promise.withResolvers<void>()
    const request = locks.request(lockName, options, () => hold.promise)
    return { request, release: () => hold.resolve() }
  }

  it('displaces the tab holding the lock and returns once the lock is free', async () => {
    const holder = holdLock()

    await takeOverActiveTab(accountId)

    await expect(holder.request).rejects.toMatchObject({ name: 'AbortError' })
    expect(locks.isHeld(lockName)).toBe(false)
  })

  it('returns at once when no tab holds the lock', async () => {
    await takeOverActiveTab(accountId)

    expect(locks.isHeld(lockName)).toBe(false)
  })

  it('waits for a tab that was queued for the lock to let go of it', async () => {
    const holder = holdLock()
    // A request queued for the lock is granted it once the steal lets go
    const queued = holdLock()
    holder.request.catch(() => {})
    setTimeout(queued.release, 20)

    await takeOverActiveTab(accountId, { pollMs: 1 })

    expect(locks.isHeld(lockName)).toBe(false)
  })

  it('gives up waiting after the timeout, leaving the engine to find the lock taken', async () => {
    const holder = holdLock()
    const queued = holdLock()
    holder.request.catch(() => {})

    await takeOverActiveTab(accountId, { timeoutMs: 20, pollMs: 1 })

    expect(locks.isHeld(lockName)).toBe(true)
    queued.release()
  })

  describe('waitForActiveTab', () => {
    it('waits for a worker that is letting go of the lock', async () => {
      const holder = holdLock()
      setTimeout(holder.release, 20)

      await waitForActiveTab(accountId, { pollMs: 1 })

      expect(locks.isHeld(lockName)).toBe(false)
      await holder.request
    })

    it('throws if a tab still holds the lock after the timeout, and leaves it there', async () => {
      const holder = holdLock()

      await expect(waitForActiveTab(accountId, { timeoutMs: 20, pollMs: 1 })).rejects.toThrow(ActiveTabTakenError)

      expect(locks.isHeld(lockName)).toBe(true)
      holder.release()
      await holder.request
    })
  })
})
