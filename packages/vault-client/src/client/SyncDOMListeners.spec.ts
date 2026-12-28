import { SyncDOMListeners, type SyncDOMListenersCallbacks } from './SyncDOMListeners'
import { getVaultStorageNames } from '../shared/storageNames'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

describe('SyncDOMListeners', () => {
  let listeners: SyncDOMListeners
  let callbacks: SyncDOMListenersCallbacks
  let setOnlineState: ReturnType<typeof vi.fn<(isOnline: boolean) => void>>
  let onVisibilityHidden: ReturnType<typeof vi.fn<() => void>>
  let onKeyringChange: ReturnType<typeof vi.fn<() => void>>
  let onReconnect: ReturnType<typeof vi.fn<() => void>>
  let onVisibilityChange: ReturnType<typeof vi.fn<(visible: boolean, returned: boolean) => void>>
  let onUserActivity: ReturnType<typeof vi.fn<() => void>>

  beforeEach(() => {
    listeners = new SyncDOMListeners()
    setOnlineState = vi.fn<(isOnline: boolean) => void>()
    onVisibilityHidden = vi.fn<() => void>()
    onKeyringChange = vi.fn<() => void>()
    onReconnect = vi.fn<() => void>()
    onVisibilityChange = vi.fn<(visible: boolean, returned: boolean) => void>()
    onUserActivity = vi.fn<() => void>()
    callbacks = {
      setOnlineState,
      onVisibilityHidden,
      onKeyringChange,
      onReconnect,
      onVisibilityChange,
      onUserActivity,
    }
  })

  afterEach(() => {
    listeners.stop()
    vi.restoreAllMocks()
  })

  it('handles online and offline events', async () => {
    listeners.start(callbacks, { startedOnline: true })

    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    await vi.waitFor(() => {
      expect(callbacks.setOnlineState).toHaveBeenCalledWith(false)
    })

    onLineSpy.mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => {
      expect(callbacks.setOnlineState).toHaveBeenCalledWith(true)
    })
  })

  it('handles visibility change to hidden', () => {
    listeners.start(callbacks, { startedOnline: true })

    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(callbacks.onVisibilityHidden).not.toHaveBeenCalled()

    visibilitySpy.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(callbacks.onVisibilityHidden).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('pagehide'))
    expect(callbacks.onVisibilityHidden).toHaveBeenCalledTimes(2)
  })

  it('reports the page visibility at start, on changes and on focus', () => {
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    listeners.start(callbacks, { startedOnline: true })
    expect(onVisibilityChange.mock.calls).toEqual([[false, false]])

    visibilitySpy.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    // Leaving the page while it's still visible isn't the user coming back
    window.dispatchEvent(new Event('pagehide'))
    expect(onVisibilityChange.mock.calls).toEqual([[false, false], [true, true], [true, true]])

    visibilitySpy.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    expect(onVisibilityChange.mock.calls.at(-1)).toEqual([false, false])
    expect(onVisibilityChange).toHaveBeenCalledTimes(4)
  })

  it('stops reporting focus once stopped', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    listeners.start(callbacks, { startedOnline: true })
    listeners.stop()

    window.dispatchEvent(new Event('focus'))
    expect(onVisibilityChange).toHaveBeenCalledTimes(1)
  })

  describe('user activity', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('reports input on the visible page at most once per throttle window', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      listeners.start(callbacks, { startedOnline: true })

      window.dispatchEvent(new Event('pointerdown'))
      window.dispatchEvent(new Event('keydown'))
      document.body.dispatchEvent(new Event('wheel', { bubbles: true }))
      expect(onUserActivity).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(SYNC_TIMEOUTS.activityReportThrottle - 1)
      window.dispatchEvent(new Event('touchstart'))
      expect(onUserActivity).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(1)
      window.dispatchEvent(new Event('touchstart'))
      expect(onUserActivity).toHaveBeenCalledTimes(2)
    })

    it('ignores input while the page is hidden', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      listeners.start(callbacks, { startedOnline: true })

      window.dispatchEvent(new Event('keydown'))
      expect(onUserActivity).not.toHaveBeenCalled()
    })

    it('stops reporting input once stopped', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      listeners.start(callbacks, { startedOnline: true })
      listeners.stop()

      window.dispatchEvent(new Event('pointerdown'))
      expect(onUserActivity).not.toHaveBeenCalled()
    })
  })

  it('handles storage events for the keyring cache key', () => {
    listeners.start(callbacks, { startedOnline: true })

    window.dispatchEvent(new StorageEvent('storage', { key: 'OTHER_KEY' }))
    expect(callbacks.onKeyringChange).not.toHaveBeenCalled()

    window.dispatchEvent(new StorageEvent('storage', { key: getVaultStorageNames().keyringCacheKey }))
    expect(callbacks.onKeyringChange).toHaveBeenCalledTimes(1)
  })

  it('handles BroadcastChannel vault events', async () => {
    listeners.start(callbacks, { startedOnline: true })

    const channel = new BroadcastChannel(getVaultStorageNames().vaultEventsChannel)
    channel.postMessage({ type: 'OTHER_EVENT' })
    expect(callbacks.onKeyringChange).not.toHaveBeenCalled()

    channel.postMessage({ type: 'KEY_ROTATED' })
    await vi.waitFor(() => {
      expect(callbacks.onKeyringChange).toHaveBeenCalledTimes(1)
    })

    channel.postMessage({ type: 'PASSWORD_CHANGED' })
    await vi.waitFor(() => {
      expect(callbacks.onKeyringChange).toHaveBeenCalledTimes(2)
    })

    channel.close()
  })

  it('ignores every event and closes the BroadcastChannel once stopped', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const closeSpy = vi.spyOn(BroadcastChannel.prototype, 'close')
    const addSpies = [vi.spyOn(window, 'addEventListener'), vi.spyOn(document, 'addEventListener')]

    listeners.start(callbacks, { startedOnline: true })
    const signals = addSpies.flatMap(spy => spy.mock.calls).map(([, , options]) => (
      (options as AddEventListenerOptions).signal
    ))
    expect(signals).not.toHaveLength(0)
    expect(signals.every(signal => signal?.aborted === false)).toBe(true)

    listeners.stop()
    expect(signals.every(signal => signal?.aborted)).toBe(true)
    expect(closeSpy).toHaveBeenCalledTimes(1)
    vi.clearAllMocks()

    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('pagehide'))
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new StorageEvent('storage', { key: getVaultStorageNames().keyringCacheKey }))
    for (const callback of Object.values(callbacks)) {
      expect(callback).not.toHaveBeenCalled()
    }
  })

  it('replaces the callbacks without listening twice when started again', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const restarted = { ...callbacks, onVisibilityChange: vi.fn(), onKeyringChange: vi.fn() }
    listeners.start(callbacks, { startedOnline: true })
    listeners.start(restarted, { startedOnline: true })
    expect(restarted.onVisibilityChange.mock.calls).toEqual([[true, false]])

    window.dispatchEvent(new StorageEvent('storage', { key: getVaultStorageNames().keyringCacheKey }))
    expect(restarted.onKeyringChange).toHaveBeenCalledTimes(1)
    expect(onKeyringChange).not.toHaveBeenCalled()
  })

  it('listens again when started after a stop', () => {
    listeners.start(callbacks, { startedOnline: true })
    listeners.stop()
    listeners.start(callbacks, { startedOnline: true })

    window.dispatchEvent(new StorageEvent('storage', { key: getVaultStorageNames().keyringCacheKey }))
    expect(onKeyringChange).toHaveBeenCalledTimes(1)
  })

  describe('reconnect callback sequencing', () => {
    it('executes in strict order: setOnlineState -> onReconnect', async () => {
      const callOrder: string[] = []
      let resolveSetOnlineState!: () => void
      const setOnlineStatePromise = new Promise<void>(resolve => {
        resolveSetOnlineState = resolve
      })

      const setOnlineState = vi.fn().mockImplementation(async (isOnline: boolean) => {
        callOrder.push(`setOnlineState:${isOnline}`)
        if (isOnline) {
          await setOnlineStatePromise
        }
      })

      const onReconnectMock = vi.fn().mockImplementation(async () => {
        callOrder.push('onReconnect')
      })

      listeners.start({
        ...callbacks,
        setOnlineState,
        onReconnect: onReconnectMock,
      }, { startedOnline: true })

      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      window.dispatchEvent(new Event('online'))

      // setOnlineState has been initiated, but has not resolved yet
      await vi.waitFor(() => {
        expect(setOnlineState).toHaveBeenCalledWith(true)
      })
      expect(callOrder).toEqual(['setOnlineState:true'])
      expect(onReconnectMock).not.toHaveBeenCalled()

      // Resolve setOnlineState
      resolveSetOnlineState()

      await vi.waitFor(() => {
        expect(onReconnectMock).toHaveBeenCalledTimes(1)
      })

      expect(callOrder).toEqual([
        'setOnlineState:true',
        'onReconnect',
      ])
    })

    it('does not invoke onReconnect on offline event', async () => {
      const setOnlineState = vi.fn().mockResolvedValue(undefined)
      const onReconnectMock = vi.fn()

      listeners.start({
        ...callbacks,
        setOnlineState,
        onReconnect: onReconnectMock,
      }, { startedOnline: true })

      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))

      await vi.waitFor(() => {
        expect(setOnlineState).toHaveBeenCalledWith(false)
      })

      expect(onReconnectMock).not.toHaveBeenCalled()
    })

    it('aborts onReconnect if network changes to offline before setOnlineState completes', async () => {
      let resolveSetOnlineState!: () => void
      const setOnlineStatePromise = new Promise<void>(resolve => {
        resolveSetOnlineState = resolve
      })

      const setOnlineState = vi.fn().mockImplementation(async (isOnline: boolean) => {
        if (isOnline) {
          await setOnlineStatePromise
        }
      })
      const onReconnectMock = vi.fn()

      listeners.start({
        ...callbacks,
        setOnlineState,
        onReconnect: onReconnectMock,
      }, { startedOnline: true })

      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      window.dispatchEvent(new Event('online'))

      await vi.waitFor(() => {
        expect(setOnlineState).toHaveBeenCalledWith(true)
      })

      // Network goes offline before setOnlineState resolves
      onLineSpy.mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))

      resolveSetOnlineState()

      await vi.waitFor(() => {
        expect(setOnlineState).toHaveBeenCalledWith(false)
      })

      expect(onReconnectMock).not.toHaveBeenCalled()
    })

    it('aborts onReconnect if listeners are stopped before setOnlineState completes', async () => {
      let resolveSetOnlineState!: () => void
      const setOnlineStatePromise = new Promise<void>(resolve => {
        resolveSetOnlineState = resolve
      })

      const setOnlineState = vi.fn().mockImplementation(async (isOnline: boolean) => {
        if (isOnline) {
          await setOnlineStatePromise
        }
      })
      const onReconnectMock = vi.fn()

      listeners.start({
        ...callbacks,
        setOnlineState,
        onReconnect: onReconnectMock,
      }, { startedOnline: true })

      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      window.dispatchEvent(new Event('online'))

      await vi.waitFor(() => {
        expect(setOnlineState).toHaveBeenCalledWith(true)
      })

      listeners.stop()
      resolveSetOnlineState()

      // Give microtasks time to run
      await new Promise(r => setTimeout(r, 10))

      expect(onReconnectMock).not.toHaveBeenCalled()
    })

    it('catches and logs onReconnect errors without unhandled promise rejection', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const setOnlineState = vi.fn().mockResolvedValue(undefined)
      const onReconnectMock = vi.fn().mockRejectedValue(new Error('Reconnect failed'))

      listeners.start({
        ...callbacks,
        setOnlineState,
        onReconnect: onReconnectMock,
      }, { startedOnline: true })

      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      window.dispatchEvent(new Event('online'))

      await vi.waitFor(() => {
        expect(onReconnectMock).toHaveBeenCalledTimes(1)
      })

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[SyncDOMListeners] onReconnect callback failed:',
        expect.any(Error),
      )
      consoleErrorSpy.mockRestore()
    })
  })
})
