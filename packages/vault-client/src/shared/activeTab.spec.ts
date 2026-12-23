import { activeTabLockName, isAnyTabActive } from './activeTab'
import { installFakeLocks, type FakeLockManager } from '../../test/fakeLocks'

describe('isAnyTabActive', () => {
  let locks: FakeLockManager
  let restore: () => void

  beforeEach(() => {
    ({ locks, restore } = installFakeLocks())
  })

  afterEach(() => {
    restore()
  })

  it('says whether an engine is running, for any account', async () => {
    const hold = Promise.withResolvers<void>()
    const other = locks.request('something-else', () => hold.promise)
    expect(await isAnyTabActive()).toBe(false)

    const active = locks.request(activeTabLockName('account-1'), () => hold.promise)
    expect(await isAnyTabActive()).toBe(true)

    hold.resolve()
    await Promise.all([other, active])
    expect(await isAnyTabActive()).toBe(false)
  })

  it('does not know when the browser can not list locks', async () => {
    vi.spyOn(locks, 'query').mockRejectedValue(new Error('Not allowed'))
    expect(await isAnyTabActive()).toBeUndefined()

    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true, writable: true })
    expect(await isAnyTabActive()).toBeUndefined()
  })
})
