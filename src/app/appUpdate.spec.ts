import type { Mock } from 'vitest'
import type { RegisterSWOptions } from 'vite-plugin-pwa/types'
import * as Sentry from '@sentry/react'
import * as appUpdate from './appUpdate'
import * as appVersion from './appVersion'
import { IDLE_WINDOW_LOCK } from './idleWindows'
import { takeUpdateNotice } from './updateNotice'
import { FLOCK_STORAGE_NAMES } from './vault/storageNames'
import { configureVaultStorageNames } from '@vault/client/storageNames'
import { installFakeWindowLocks, type FakeWindowLocks } from '../utils/fakeWindowLocks'
import { spyOnExports } from '../utils/testUtils'
import { isAppUpdateAvailable } from '../state/slices/uiSlice'
import { useAppStore } from '../state/store'

describe('app updates', () => {
  let options: RegisterSWOptions
  let updateSW: Mock<(reloadPage?: boolean) => Promise<void>>
  let stopAppUpdates: () => void
  const registration = Object.assign(new EventTarget(), { update: vi.fn(async () => undefined) })

  function register(updateOptions?: appUpdate.AppUpdateOptions) {
    stopAppUpdates = appUpdate.registerAppUpdates(registerOptions => {
      options = registerOptions ?? {}
      return updateSW
    }, updateOptions)
    options.onRegisteredSW?.('/service-worker.js', registration as unknown as ServiceWorkerRegistration)
  }

  beforeEach(() => {
    useAppStore.setState({ loggedIn: false, appUpdateReady: false })
    registration.update.mockClear()
    updateSW = vi.fn<(reloadPage?: boolean) => Promise<void>>(async () => undefined)
    register()
  })

  afterEach(() => {
    stopAppUpdates()
    useAppStore.setState({ loggedIn: false, appUpdateReady: false })
  })

  it('signals a new version is ready and applies it once requested while nobody is logged in', () => {
    options.onNeedRefresh?.()
    expect(useAppStore.getState().appUpdateReady).toBe(true)
    expect(updateSW).not.toHaveBeenCalled()

    appUpdate.requestAppUpdate()
    expect(updateSW).toHaveBeenCalledWith(true)
    expect(useAppStore.getState().appUpdateReady).toBe(false)
  })

  it('does not apply an update until requested', () => {
    options.onNeedRefresh?.()
    expect(useAppStore.getState().appUpdateReady).toBe(true)
    expect(updateSW).not.toHaveBeenCalled()

    useAppStore.setState({ loggedIn: false })
    expect(updateSW).not.toHaveBeenCalled()
  })

  it('applies once requested while logged in', () => {
    useAppStore.setState({ loggedIn: true })

    options.onNeedRefresh?.()
    expect(updateSW).not.toHaveBeenCalled()

    appUpdate.requestAppUpdate()
    expect(updateSW).toHaveBeenCalledWith(true)
    expect(useAppStore.getState().appUpdateReady).toBe(false)
  })

  it('does not interrupt a login, and applies it afterwards if the login failed', async () => {
    let finishLogin: () => void = () => {}
    const login = appUpdate.whileLoggingIn(() => new Promise<void>((resolve, reject) => {
      finishLogin = () => reject(new Error('Incorrect password'))
    }))

    options.onNeedRefresh?.()
    expect(useAppStore.getState().appUpdateReady).toBe(true)
    appUpdate.requestAppUpdate()
    expect(updateSW).not.toHaveBeenCalled()

    finishLogin()
    await expect(login).rejects.toThrow('Incorrect password')
    expect(updateSW).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().appUpdateReady).toBe(false)
  })

  it('keeps waiting after a successful login', async () => {
    const login = appUpdate.whileLoggingIn(async () => {
      options.onNeedRefresh?.()
      appUpdate.requestAppUpdate()
      useAppStore.setState({ loggedIn: true })
    })

    await login
    expect(updateSW).not.toHaveBeenCalled()
    expect(useAppStore.getState().appUpdateReady).toBe(true)

    appUpdate.requestAppUpdate()
    expect(updateSW).toHaveBeenCalledTimes(1)
  })

  it('applies a forced update mid-session', () => {
    useAppStore.setState({ loggedIn: true })
    options.onNeedRefresh?.()

    appUpdate.forceAppUpdate()
    expect(updateSW).toHaveBeenCalledTimes(1)
  })

  it('applies a forced update once the new version is ready', () => {
    useAppStore.setState({ loggedIn: true })
    appUpdate.forceAppUpdate()
    expect(updateSW).not.toHaveBeenCalled()

    options.onNeedRefresh?.()
    expect(updateSW).toHaveBeenCalledTimes(1)
  })

  it('checks for a new version on request', async () => {
    await appUpdate.checkForAppUpdate()
    expect(registration.update).toHaveBeenCalledTimes(1)
  })

  describe('locking before the reload', () => {
    let lockBeforeReload: Mock<() => Promise<void>>

    beforeEach(() => {
      stopAppUpdates()
      lockBeforeReload = vi.fn(async () => {
        useAppStore.setState({ loggedIn: false })
      })
      register({ lockBeforeReload })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('locks a logged-in tab before reloading into the new version', async () => {
      useAppStore.setState({ loggedIn: true })
      options.onNeedRefresh?.()

      appUpdate.requestAppUpdate()
      expect(lockBeforeReload).toHaveBeenCalledTimes(1)
      expect(appUpdate.isApplyingAppUpdate()).toBe(true)
      await vi.waitFor(() => expect(updateSW).toHaveBeenCalledWith(true))
      expect(lockBeforeReload.mock.invocationCallOrder[0]).toBeLessThan(updateSW.mock.invocationCallOrder[0])
    })

    it('does not lock a tab that is already locked', () => {
      options.onNeedRefresh?.()
      appUpdate.requestAppUpdate()

      expect(lockBeforeReload).not.toHaveBeenCalled()
      expect(updateSW).toHaveBeenCalledWith(true)
    })

    it('reloads anyway if locking fails or hangs', async () => {
      vi.useFakeTimers()
      useAppStore.setState({ loggedIn: true })
      lockBeforeReload.mockImplementation(() => new Promise<void>(() => {}))
      options.onNeedRefresh?.()

      appUpdate.requestAppUpdate()
      await vi.advanceTimersByTimeAsync(4_999)
      expect(updateSW).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(updateSW).toHaveBeenCalledWith(true)
    })
  })

  describe('checking for updates', () => {
    let visibility: DocumentVisibilityState

    beforeEach(() => {
      vi.useFakeTimers()
      visibility = 'visible'
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
      stopAppUpdates()
      register()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    function becomeVisible() {
      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    }

    it('checks when the app comes back after a while', () => {
      becomeVisible()
      expect(registration.update).not.toHaveBeenCalled()

      vi.setSystemTime(Date.now() + appUpdate.UPDATE_CHECK_INTERVAL_MS)
      becomeVisible()
      expect(registration.update).toHaveBeenCalledTimes(1)

      becomeVisible()
      expect(registration.update).toHaveBeenCalledTimes(1)
    })

    it('checks periodically while visible, but not while hidden', async () => {
      await vi.advanceTimersByTimeAsync(appUpdate.UPDATE_CHECK_INTERVAL_MS)
      expect(registration.update).toHaveBeenCalledTimes(1)

      visibility = 'hidden'
      await vi.advanceTimersByTimeAsync(appUpdate.UPDATE_CHECK_INTERVAL_MS)
      expect(registration.update).toHaveBeenCalledTimes(1)
    })

    it('checks when the device comes back online while visible', () => {
      window.dispatchEvent(new Event('online'))
      expect(registration.update).toHaveBeenCalledTimes(1)

      visibility = 'hidden'
      window.dispatchEvent(new Event('online'))
      expect(registration.update).toHaveBeenCalledTimes(1)
    })

    it('stops checking once stopped', async () => {
      stopAppUpdates()
      await vi.advanceTimersByTimeAsync(appUpdate.UPDATE_CHECK_INTERVAL_MS)
      becomeVisible()
      window.dispatchEvent(new Event('online'))
      expect(registration.update).not.toHaveBeenCalled()
      register()
    })
  })

  describe('applying a new version while the page is untouched', () => {
    type Worker = EventTarget & {
      state: string
      postMessage: Mock<(message: { type: string }, transfer?: MessagePort[]) => void>
    }
    let windows: number | undefined
    let reload: Mock<() => void>
    let swRegistration: EventTarget & {
      active: Worker | null
      waiting: Worker | null
      installing: Worker | null
      update: Mock<() => Promise<void>>
    }
    let container: EventTarget & {
      controller: object | null
      getRegistration: () => Promise<typeof swRegistration>
    }

    function createWorker(state: string): Worker {
      return Object.assign(new EventTarget(), {
        state,
        postMessage: vi.fn((message: { type: string }, transfer?: MessagePort[]) => {
          if (message.type === 'COUNT_WINDOWS' && windows !== undefined) {
            transfer?.[0]?.postMessage({ windows })
          }
        }),
      })
    }

    function finishInstalling(worker: Worker) {
      worker.state = 'installed'
      swRegistration.installing = null
      swRegistration.waiting = worker
      worker.dispatchEvent(new Event('statechange'))
    }

    beforeEach(() => {
      windows = 1
      reload = vi.fn()
      vi.stubGlobal('location', { ...window.location, reload })
      swRegistration = Object.assign(new EventTarget(), {
        active: createWorker('activated'),
        waiting: createWorker('installed'),
        installing: null,
        update: vi.fn(async () => undefined),
      })
      container = Object.assign(new EventTarget(), {
        controller: {},
        getRegistration: async () => swRegistration,
      })
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      stopAppUpdates()
    })

    afterEach(() => {
      vi.useRealTimers()
      stopAppUpdates()
      vi.unstubAllGlobals()
      delete (navigator as { serviceWorker?: unknown }).serviceWorker
    })

    const skipWaitingSent = (worker = swRegistration.waiting) => (
      worker?.postMessage.mock.calls.some(([message]) => message.type === 'SKIP_WAITING') ?? false
    )

    it('applies a version already waiting at startup when this is the only window', async () => {
      register()
      await vi.waitFor(() => expect(skipWaitingSent()).toBe(true))
      expect(appUpdate.isApplyingAppUpdate()).toBe(true)
      expect(swRegistration.update).not.toHaveBeenCalled()
    })

    it('applies a version that finishes installing during startup, before the startup check settles', async () => {
      const installing = createWorker('installing')
      swRegistration.waiting = null
      swRegistration.update.mockImplementation(async () => {
        swRegistration.installing = installing
      })
      let settled = false
      register()
      void appUpdate.whenUpdateCheckSettled().then(() => { settled = true })

      await vi.waitFor(() => expect(swRegistration.update).toHaveBeenCalledTimes(1))
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(settled).toBe(false)

      finishInstalling(installing)
      await vi.waitFor(() => expect(settled).toBe(true))
      expect(skipWaitingSent(installing)).toBe(true)
      expect(appUpdate.isApplyingAppUpdate()).toBe(true)
    })

    it('stops holding up the startup check when installing takes too long', async () => {
      vi.useFakeTimers()
      swRegistration.waiting = null
      swRegistration.update.mockImplementation(async () => {
        swRegistration.installing = createWorker('installing')
      })
      let settled = false
      register()
      void appUpdate.whenUpdateCheckSettled().then(() => { settled = true })

      await vi.advanceTimersByTimeAsync(appUpdate.UNTOUCHED_UPDATE_WAIT_MS - 1)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      expect(appUpdate.isApplyingAppUpdate()).toBe(false)
    })

    it('applies a version found later while the page is still untouched', async () => {
      swRegistration.waiting = null
      register()
      await appUpdate.whenUpdateCheckSettled()

      swRegistration.waiting = createWorker('installed')
      options.onNeedRefresh?.()
      await vi.waitFor(() => expect(skipWaitingSent()).toBe(true))
    })

    it('leaves a version found later to the prompt once the user has used the page', async () => {
      swRegistration.waiting = null
      register()
      await appUpdate.whenUpdateCheckSettled()

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
      swRegistration.waiting = createWorker('installed')
      options.onNeedRefresh?.()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(swRegistration.waiting.postMessage).not.toHaveBeenCalled()
      expect(useAppStore.getState().appUpdateReady).toBe(true)
    })

    describe('on the login page', () => {
      beforeEach(async () => {
        swRegistration.waiting = null
        register()
        await appUpdate.whenUpdateCheckSettled()
        window.dispatchEvent(new KeyboardEvent('keydown'))
        swRegistration.waiting = createWorker('installed')
      })

      afterEach(() => {
        appUpdate.setLoginPageIdle(false)
      })

      it('applies a version found after the page was touched, while nothing would be lost', async () => {
        appUpdate.setLoginPageIdle(true)
        options.onNeedRefresh?.()
        await vi.waitFor(() => expect(skipWaitingSent()).toBe(true))
      })

      it('applies a version that was already waiting when it checks for one', async () => {
        options.onNeedRefresh?.()
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(skipWaitingSent()).toBe(false)

        appUpdate.setLoginPageIdle(true)
        await appUpdate.checkForAppUpdate()
        expect(skipWaitingSent()).toBe(true)
      })

      it('leaves it to the prompt once there is something to lose', async () => {
        appUpdate.setLoginPageIdle(true)
        appUpdate.setLoginPageIdle(false)
        await appUpdate.checkForAppUpdate()
        expect(skipWaitingSent()).toBe(false)
      })

      it('does not interrupt a login', async () => {
        appUpdate.setLoginPageIdle(true)
        await appUpdate.whileLoggingIn(() => appUpdate.checkForAppUpdate())
        expect(skipWaitingSent()).toBe(false)
      })
    })

    it('leaves it to the prompt while logged in', async () => {
      useAppStore.setState({ loggedIn: true })
      register()
      await appUpdate.whenUpdateCheckSettled()
      expect(skipWaitingSent()).toBe(false)
    })

    it('leaves it to the prompt when other windows are open', async () => {
      windows = 2
      register()
      await appUpdate.whenUpdateCheckSettled()
      expect(swRegistration.waiting?.postMessage).toHaveBeenCalledTimes(1)
      expect(skipWaitingSent()).toBe(false)
    })

    it('leaves it to the prompt when the waiting version can not count windows', async () => {
      vi.useFakeTimers()
      windows = undefined
      register()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(skipWaitingSent()).toBe(false)
    })

    it('leaves it alone once a login has started, even one that was cancelled', async () => {
      let finishLogin: () => void = () => {}
      register()
      const login = appUpdate.whileLoggingIn(() => new Promise<void>((resolve, reject) => {
        finishLogin = () => reject(new Error('Cancelled'))
      }))
      await appUpdate.whenUpdateCheckSettled()
      expect(skipWaitingSent()).toBe(false)

      finishLogin()
      await expect(login).rejects.toThrow('Cancelled')
      options.onNeedRefresh?.()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(skipWaitingSent()).toBe(false)
    })

    describe('when the vault locks', () => {
      async function startUsedSession() {
        swRegistration.waiting = null
        register()
        await appUpdate.whenUpdateCheckSettled()
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
        useAppStore.setState({ loggedIn: true })
        swRegistration.update.mockClear()
      }

      it('applies a version that was waiting, holding the login page until it has', async () => {
        await startUsedSession()
        swRegistration.waiting = createWorker('installed')
        options.onNeedRefresh?.()
        expect(skipWaitingSent()).toBe(false)

        useAppStore.setState({ loggedIn: false })
        await appUpdate.whenUpdateCheckSettled()
        expect(skipWaitingSent()).toBe(true)
        expect(appUpdate.isApplyingAppUpdate()).toBe(true)
        expect(useAppStore.getState().appUpdateReady).toBe(false)
      })

      it('looks for a new version and applies it once installed', async () => {
        await startUsedSession()
        const installing = createWorker('installing')
        swRegistration.update.mockImplementation(async () => {
          swRegistration.installing = installing
          setTimeout(() => finishInstalling(installing), 0)
        })

        useAppStore.setState({ loggedIn: false })
        await appUpdate.whenUpdateCheckSettled()
        expect(swRegistration.update).toHaveBeenCalledTimes(1)
        expect(skipWaitingSent(installing)).toBe(true)
      })

      it('leaves it to the prompt when other windows are open', async () => {
        await startUsedSession()
        windows = 2
        swRegistration.waiting = createWorker('installed')

        useAppStore.setState({ loggedIn: false })
        await appUpdate.whenUpdateCheckSettled()
        expect(skipWaitingSent()).toBe(false)
      })

      it('leaves a version found later to the prompt once the user starts unlocking', async () => {
        await startUsedSession()
        useAppStore.setState({ loggedIn: false })
        await appUpdate.whenUpdateCheckSettled()

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
        swRegistration.waiting = createWorker('installed')
        options.onNeedRefresh?.()
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(skipWaitingSent()).toBe(false)
        expect(useAppStore.getState().appUpdateReady).toBe(true)
      })

      it('does not count the lock before an update as a lock', async () => {
        const lockBeforeReload = vi.fn(async () => {
          useAppStore.setState({ loggedIn: false })
        })
        swRegistration.waiting = null
        register({ lockBeforeReload })
        await appUpdate.whenUpdateCheckSettled()
        swRegistration.update.mockClear()
        useAppStore.setState({ loggedIn: true })
        options.onNeedRefresh?.()

        appUpdate.requestAppUpdate()
        await vi.waitFor(() => expect(updateSW).toHaveBeenCalledTimes(1))
        expect(swRegistration.update).not.toHaveBeenCalled()
      })
    })

    it('does nothing on a page no service worker controls', async () => {
      container.controller = null
      register()
      await appUpdate.whenUpdateCheckSettled()
      expect(swRegistration.waiting?.postMessage).not.toHaveBeenCalled()
      expect(swRegistration.update).not.toHaveBeenCalled()
    })

    /** Registers with the real registration, as the plugin does, on a page the user has used */
    async function registerUsedPage() {
      swRegistration.waiting = null
      register()
      await appUpdate.whenUpdateCheckSettled()
      options.onRegisteredSW?.('/service-worker.js', swRegistration as unknown as ServiceWorkerRegistration)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    }

    function startInstalling(): Worker {
      const worker = createWorker('installing')
      swRegistration.installing = worker
      swRegistration.dispatchEvent(new Event('updatefound'))
      return worker
    }

    function takeOver() {
      container.controller = {}
      container.dispatchEvent(new Event('controllerchange'))
    }

    describe('watching for versions the plugin misses', () => {
      it('offers every version that installs, even after "Not now"', async () => {
        await registerUsedPage()
        for (let version = 0; version < 3; version += 1) {
          finishInstalling(startInstalling())
          expect(useAppStore.getState().appUpdateReady).toBe(true)
          expect(useAppStore.getState().appUpdateDismissed).toBe(false)
          useAppStore.getState().dismissAppUpdate()
        }
      })

      it('offers a version that installs after an earlier one failed to', async () => {
        await registerUsedPage()
        const failed = startInstalling()
        failed.state = 'redundant'
        failed.dispatchEvent(new Event('statechange'))
        expect(useAppStore.getState().appUpdateReady).toBe(false)

        finishInstalling(startInstalling())
        expect(useAppStore.getState().appUpdateReady).toBe(true)
      })

      it('offers a version that was already installing when the page registered', async () => {
        const installing = createWorker('installing')
        swRegistration.waiting = null
        register()
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
        swRegistration.installing = installing
        options.onRegisteredSW?.('/service-worker.js', swRegistration as unknown as ServiceWorkerRegistration)
        finishInstalling(installing)
        expect(useAppStore.getState().appUpdateReady).toBe(true)
      })

      it('keeps "Not now" when the plugin reports the same version again', async () => {
        await registerUsedPage()
        finishInstalling(startInstalling())
        useAppStore.getState().dismissAppUpdate()

        options.onNeedRefresh?.()
        expect(useAppStore.getState().appUpdateDismissed).toBe(true)
      })

      it('does not offer the first version a browser installs', async () => {
        swRegistration.active = null
        await registerUsedPage()
        const first = startInstalling()
        finishInstalling(first)
        expect(useAppStore.getState().appUpdateReady).toBe(false)
      })

      it('stops watching once stopped', async () => {
        await registerUsedPage()
        const installing = startInstalling()
        stopAppUpdates()
        finishInstalling(installing)
        finishInstalling(startInstalling())
        takeOver()
        expect(useAppStore.getState().appUpdateReady).toBe(false)
        expect(reload).not.toHaveBeenCalled()
      })
    })

    describe('reloading when the new version takes over', () => {
      it('reloads once, though the plugin asks for a reload too', async () => {
        await registerUsedPage()
        finishInstalling(startInstalling())
        appUpdate.requestAppUpdate()
        expect(updateSW).toHaveBeenCalledTimes(1)
        expect(reload).not.toHaveBeenCalled()

        takeOver()
        options.onNeedReload?.()
        takeOver()
        expect(reload).toHaveBeenCalledTimes(1)
      })

      it('reloads once after applying a version by itself', async () => {
        register()
        await vi.waitFor(() => expect(skipWaitingSent()).toBe(true))
        takeOver()
        expect(reload).toHaveBeenCalledTimes(1)
      })

      it('locks first when another window applied it', async () => {
        const lockBeforeReload = vi.fn(async () => {
          expect(reload).not.toHaveBeenCalled()
          useAppStore.setState({ loggedIn: false })
        })
        register({ lockBeforeReload })
        useAppStore.setState({ loggedIn: true })
        takeOver()
        await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
        expect(lockBeforeReload).toHaveBeenCalledTimes(1)
      })

      it('reloads a page no service worker controls once the new version is active', async () => {
        container.controller = null
        await registerUsedPage()
        const worker = startInstalling()
        finishInstalling(worker)
        appUpdate.requestAppUpdate()
        worker.state = 'activated'
        worker.dispatchEvent(new Event('statechange'))
        expect(reload).toHaveBeenCalledTimes(1)
      })

      it('does not reload when a page gets its first service worker', async () => {
        container.controller = null
        await registerUsedPage()
        takeOver()
        expect(reload).not.toHaveBeenCalled()
      })
    })

    describe('when the new version does not take over', () => {
      beforeEach(() => {
        vi.useFakeTimers()
      })

      it('offers it again, without retrying by itself', async () => {
        const waiting = swRegistration.waiting!
        register()
        options.onRegisteredSW?.('/service-worker.js', swRegistration as unknown as ServiceWorkerRegistration)
        await vi.advanceTimersByTimeAsync(100)
        expect(appUpdate.isApplyingAppUpdate()).toBe(true)
        expect(useAppStore.getState().appUpdateReady).toBe(false)
        let settled = false
        void appUpdate.whenNotApplyingAppUpdate().then(() => { settled = true })

        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS)
        expect(settled).toBe(true)
        expect(appUpdate.isApplyingAppUpdate()).toBe(false)
        expect(useAppStore.getState().appUpdateReady).toBe(true)

        waiting.postMessage.mockClear()
        await appUpdate.checkForAppUpdate()
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS * 2)
        expect(skipWaitingSent(waiting)).toBe(false)

        appUpdate.requestAppUpdate()
        expect(updateSW).toHaveBeenCalledTimes(1)
      })

      it('still applies a later version by itself', async () => {
        register()
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS + 100)
        options.onRegisteredSW?.('/service-worker.js', swRegistration as unknown as ServiceWorkerRegistration)
        const next = startInstalling()
        finishInstalling(next)
        await vi.advanceTimersByTimeAsync(100)
        expect(skipWaitingSent(next)).toBe(true)
      })

      it.each([
        ['requested', () => appUpdate.requestAppUpdate()],
        ['forced', () => appUpdate.forceAppUpdate()],
      ])('offers a %s update again, without retrying by itself', async (_kind, apply) => {
        swRegistration.waiting = null
        register()
        await vi.advanceTimersByTimeAsync(100)
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
        options.onNeedRefresh?.()
        apply()
        expect(appUpdate.isApplyingAppUpdate()).toBe(true)
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS)
        expect(appUpdate.isApplyingAppUpdate()).toBe(false)
        expect(useAppStore.getState().appUpdateReady).toBe(true)

        await expect(appUpdate.whileLoggingIn(() => Promise.reject(new Error('Cancelled')))).rejects.toThrow()
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS)
        expect(updateSW).toHaveBeenCalledTimes(1)
      })

      it('locks and reloads if it takes over late, after the user has logged in', async () => {
        const lockBeforeReload = vi.fn(async () => {
          useAppStore.setState({ loggedIn: false })
        })
        register({ lockBeforeReload })
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS + 100)
        useAppStore.setState({ loggedIn: true })
        takeOver()
        await vi.advanceTimersByTimeAsync(0)
        expect(lockBeforeReload).toHaveBeenCalledTimes(1)
        expect(reload).toHaveBeenCalledTimes(1)
      })
    })

    describe('telling the user', () => {
      let release: string

      beforeEach(() => {
        sessionStorage.clear()
        release = 'old'
        spyOnExports(appVersion, { getAppRelease: () => release })
      })

      afterEach(() => {
        sessionStorage.clear()
      })

      /** Loads the page that follows, running the new version */
      function loadNextPage() {
        stopAppUpdates()
        release = 'new'
        register()
        return useAppStore.getState().appUpdateNotice
      }

      it('says so while a version is applied, until it stalls', async () => {
        vi.useFakeTimers()
        register()
        expect(useAppStore.getState().appUpdateApplying).toBe(false)
        await vi.advanceTimersByTimeAsync(100)
        expect(useAppStore.getState().appUpdateApplying).toBe(true)
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS)
        expect(useAppStore.getState().appUpdateApplying).toBe(false)
        expect(loadNextPage()).toBeNull()
      })

      it('says so while a logged-in page locks', async () => {
        await registerUsedPage()
        stopAppUpdates()
        register({ lockBeforeReload: () => new Promise<void>(() => {}) })
        useAppStore.setState({ loggedIn: true })
        options.onNeedRefresh?.()
        appUpdate.forceAppUpdate()
        expect(useAppStore.getState().appUpdateApplying).toBe(true)
      })

      it('tells the next page about a version applied by itself', async () => {
        register()
        await vi.waitFor(() => expect(skipWaitingSent()).toBe(true))
        takeOver()
        expect(loadNextPage()).toBe('updated')
        // An ordinary reload
        expect(loadNextPage()).toBeNull()
      })

      it('tells the next page that a forced update locked the app', async () => {
        await registerUsedPage()
        stopAppUpdates()
        register({ lockBeforeReload: async () => { useAppStore.setState({ loggedIn: false }) } })
        useAppStore.setState({ loggedIn: true })
        options.onNeedRefresh?.()
        appUpdate.forceAppUpdate()
        await vi.waitFor(() => expect(updateSW).toHaveBeenCalledTimes(1))
        takeOver()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(loadNextPage()).toBe('forcedLock')
      })

      it('says nothing about a version that another window applied', async () => {
        await registerUsedPage()
        takeOver()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(takeUpdateNotice()).toBeNull()
      })

      it('tells the next page why a build that could not carry on reloaded', async () => {
        await registerUsedPage()
        appUpdate.lockThenReload()
        expect(loadNextPage()).toBe('forced')
      })
    })

    describe('reporting failures', () => {
      let captureMessage: Mock<typeof Sentry.captureMessage>

      beforeEach(() => {
        captureMessage = vi.spyOn(Sentry, 'captureMessage').mockReturnValue('')
        vi.stubGlobal('fetch', vi.fn(async () => new Response('', { headers: { 'Content-Type': 'text/javascript' } })))
      })

      function failInstalling(worker: Worker, file: string) {
        container.dispatchEvent(new MessageEvent('message', { data: { type: 'PRECACHE_FAILED', file, status: 404 } }))
        worker.state = 'redundant'
        swRegistration.installing = null
        worker.dispatchEvent(new Event('statechange'))
      }

      it('reports a version that fails to install', async () => {
        await registerUsedPage()
        failInstalling(startInstalling(), '/assets/main-abc.js')
        await vi.waitFor(() => expect(captureMessage).toHaveBeenCalledTimes(1))
      })

      it('does not report an installed version that a newer one replaces', async () => {
        await registerUsedPage()
        const worker = startInstalling()
        finishInstalling(worker)
        worker.state = 'redundant'
        worker.dispatchEvent(new Event('statechange'))
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(captureMessage).not.toHaveBeenCalled()
      })

      it('reports a registration that fails', async () => {
        await registerUsedPage()
        options.onRegisterError?.(new TypeError('ServiceWorker script evaluation failed'))
        await vi.waitFor(() => expect(captureMessage).toHaveBeenCalledTimes(1))
      })

      it('reports a version that does not take over, but not when the device slept through the wait', async () => {
        vi.useFakeTimers()
        register()
        await vi.advanceTimersByTimeAsync(100)
        expect(appUpdate.isApplyingAppUpdate()).toBe(true)
        vi.setSystemTime(Date.now() + 60 * 60_000)
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS)
        expect(appUpdate.isApplyingAppUpdate()).toBe(false)
        expect(captureMessage).not.toHaveBeenCalled()

        options.onNeedRefresh?.()
        appUpdate.requestAppUpdate()
        await vi.advanceTimersByTimeAsync(appUpdate.TAKEOVER_TIMEOUT_MS)
        expect(captureMessage).toHaveBeenCalledTimes(1)
      })
    })

    describe('with other windows open', () => {
      const ACTIVE_LOCK = `${FLOCK_STORAGE_NAMES.accountPrefixes.leaderLock}account-1`
      let locks: FakeWindowLocks

      beforeEach(() => {
        configureVaultStorageNames(FLOCK_STORAGE_NAMES)
        locks = installFakeWindowLocks()
        windows = 2
      })

      afterEach(() => {
        stopAppUpdates()
        locks.restore()
        useAppStore.setState({ displaced: false })
      })

      async function isIdle() {
        // A lock is let go of asynchronously
        await new Promise(resolve => setTimeout(resolve, 0))
        const { held = [] } = await locks.manager.query()
        return held.some(lock => lock.name === IDLE_WINDOW_LOCK)
      }

      it('applies it while every other window has nothing to lose', async () => {
        locks.hold(IDLE_WINDOW_LOCK, 'other')
        register()
        await appUpdate.whenUpdateCheckSettled()
        expect(skipWaitingSent()).toBe(true)
      })

      it('leaves it alone while any window has not said it is idle', async () => {
        windows = 3
        locks.hold(IDLE_WINDOW_LOCK, 'other')
        register()
        await appUpdate.whenUpdateCheckSettled()
        expect(skipWaitingSent()).toBe(false)
      })

      it('says this window is idle until something could be lost', async () => {
        swRegistration.waiting = null
        register()
        expect(await isIdle()).toBe(true)

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
        expect(await isIdle()).toBe(false)

        appUpdate.setLoginPageIdle(true)
        expect(await isIdle()).toBe(true)
        await appUpdate.whileLoggingIn(async () => {
          expect(await isIdle()).toBe(false)
        })
        expect(await isIdle()).toBe(true)
        appUpdate.setLoginPageIdle(false)
        expect(await isIdle()).toBe(false)
      })

      it('says a displaced window is idle, but not an active one', async () => {
        swRegistration.waiting = null
        register()
        useAppStore.setState({ loggedIn: true })
        expect(await isIdle()).toBe(false)
        useAppStore.setState({ displaced: true })
        expect(await isIdle()).toBe(true)
        useAppStore.setState({ displaced: false })
        expect(await isIdle()).toBe(false)
      })

      const isOffered = () => isAppUpdateAvailable(useAppStore.getState())

      it.each([
        ['locked', { loggedIn: false }],
        ['displaced', { loggedIn: true, displaced: true }],
      ])('offers it from a %s window only once no other window is active', async (_kind, state) => {
        vi.useFakeTimers()
        const releaseActive = locks.hold(ACTIVE_LOCK, 'other')
        await registerUsedPage()
        useAppStore.setState(state)
        finishInstalling(startInstalling())
        expect(isOffered()).toBe(false)
        await vi.advanceTimersByTimeAsync(appUpdate.HELD_UPDATE_CHECK_MS)
        expect(isOffered()).toBe(false)

        releaseActive()
        await vi.advanceTimersByTimeAsync(appUpdate.HELD_UPDATE_CHECK_MS)
        expect(isOffered()).toBe(true)
        appUpdate.requestAppUpdate()
        await vi.advanceTimersByTimeAsync(0)
        expect(updateSW).toHaveBeenCalledTimes(1)
      })

      it('does not apply it if another window became active since it was offered', async () => {
        await registerUsedPage()
        finishInstalling(startInstalling())
        await vi.waitFor(() => expect(isOffered()).toBe(true))

        locks.hold(ACTIVE_LOCK, 'other')
        appUpdate.requestAppUpdate()
        await vi.waitFor(() => expect(isOffered()).toBe(false))
        expect(updateSW).not.toHaveBeenCalled()
      })

      it('offers it in the active window', async () => {
        locks.hold(ACTIVE_LOCK, 'this-window')
        await registerUsedPage()
        useAppStore.setState({ loggedIn: true })
        finishInstalling(startInstalling())
        expect(isOffered()).toBe(true)
        appUpdate.requestAppUpdate()
        expect(updateSW).toHaveBeenCalledTimes(1)
      })

      it('still offers it when the browser can not say whether a window is active', async () => {
        vi.spyOn(locks.manager, 'query').mockRejectedValue(new Error('Not allowed'))
        await registerUsedPage()
        finishInstalling(startInstalling())
        await vi.waitFor(() => expect(isOffered()).toBe(true))
      })

      it('applies it by itself once the active window has gone', async () => {
        vi.useFakeTimers()
        const releaseActive = locks.hold(ACTIVE_LOCK, 'other')
        register()
        await vi.advanceTimersByTimeAsync(0)
        options.onNeedRefresh?.()
        await vi.advanceTimersByTimeAsync(appUpdate.HELD_UPDATE_CHECK_MS)
        expect(skipWaitingSent()).toBe(false)

        releaseActive()
        windows = 1
        await vi.advanceTimersByTimeAsync(appUpdate.HELD_UPDATE_CHECK_MS)
        expect(skipWaitingSent()).toBe(true)
      })
    })

    describe('reloading without a new version', () => {
      it('locks first, having saved the field being typed in', async () => {
        const events: string[] = []
        const input = document.body.appendChild(document.createElement('input'))
        input.addEventListener('blur', () => events.push('saved'))
        input.focus()
        reload.mockImplementation(() => events.push('reloaded'))
        register({ lockBeforeReload: async () => { events.push('locked') } })
        useAppStore.setState({ loggedIn: true })

        appUpdate.lockThenReload()
        await vi.waitFor(() => expect(events).toEqual(['saved', 'locked', 'reloaded']))
        input.remove()
      })

      it('reloads anyway if locking hangs', async () => {
        vi.useFakeTimers()
        register({ lockBeforeReload: () => new Promise<void>(() => {}) })
        useAppStore.setState({ loggedIn: true })
        appUpdate.lockThenReload()
        await vi.advanceTimersByTimeAsync(5_100)
        expect(reload).toHaveBeenCalledTimes(1)
      })

      it('reloads at once while locked', () => {
        register()
        appUpdate.lockThenReload()
        expect(reload).toHaveBeenCalledTimes(1)
      })
    })
  })
})
