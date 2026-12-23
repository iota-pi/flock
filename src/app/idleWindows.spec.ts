import { countIdleWindows, IDLE_WINDOW_LOCK, setWindowIdle } from './idleWindows'
import { installFakeWindowLocks, type FakeWindowLocks } from '../utils/fakeWindowLocks'

describe('idle windows', () => {
  let locks: FakeWindowLocks

  beforeEach(() => {
    locks = installFakeWindowLocks()
  })

  afterEach(() => {
    setWindowIdle(false)
    locks.restore()
  })

  it('counts this window only while it is idle', async () => {
    expect(await countIdleWindows()).toBe(0)
    setWindowIdle(true)
    setWindowIdle(true)
    expect(await countIdleWindows()).toBe(1)
    setWindowIdle(false)
    await Promise.resolve()
    expect(await countIdleWindows()).toBe(0)
  })

  it('counts a window holding the lock twice once', async () => {
    locks.hold(IDLE_WINDOW_LOCK, 'other')
    locks.hold(IDLE_WINDOW_LOCK, 'other')
    locks.hold('something-else', 'third')
    expect(await countIdleWindows()).toBe(1)
  })

  it('counts none when the browser can not say', async () => {
    setWindowIdle(true)
    vi.spyOn(locks.manager, 'query').mockRejectedValue(new Error('Not allowed'))
    expect(await countIdleWindows()).toBe(0)
  })
})
