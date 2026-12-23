import type { Mock } from 'vitest'
import * as Sentry from '@sentry/react'
import { filterIgnoredEvents, getAppSentryConfig } from './sentry'
import * as updateFailures from './updateFailures'

describe('reporting failed updates', () => {
  let captureMessage: Mock<typeof Sentry.captureMessage>
  let fetchSite: Mock<typeof fetch>
  let registration: { installing: unknown, waiting: unknown, active: unknown }

  const respond = (contentType: string, status = 200) => (
    new Response(null, { status, headers: { 'Content-Type': contentType } })
  )
  /** Lets the check of the site, and the report that follows it, finish */
  const settle = () => new Promise(resolve => { setTimeout(resolve, 5) })

  beforeEach(() => {
    captureMessage = vi.spyOn(Sentry, 'captureMessage').mockReturnValue('')
    fetchSite = vi.fn<typeof fetch>(async () => respond('text/javascript'))
    vi.stubGlobal('fetch', fetchSite)
    registration = { installing: null, waiting: null, active: {} }
    updateFailures.resetUpdateFailures()
  })

  afterEach(() => {
    updateFailures.resetUpdateFailures()
    vi.unstubAllGlobals()
  })

  describe('an install', () => {
    async function failInstall(failure?: { file: string, status?: number }) {
      if (failure) {
        updateFailures.handlePrecacheFailureMessage(
          new MessageEvent('message', { data: { type: 'PRECACHE_FAILED', ...failure } }),
        )
      }
      updateFailures.handleInstallFailure(
        { state: 'redundant' } as ServiceWorker,
        registration as unknown as ServiceWorkerRegistration,
      )
      await settle()
    }

    it('reports the file the server got wrong, once per page', async () => {
      await failInstall({ file: '/assets/main-abc.js', status: 200 })
      expect(captureMessage).toHaveBeenCalledWith('A new version failed to install', {
        level: 'error',
        tags: { appUpdateFailure: 'install' },
        extra: { file: '/assets/main-abc.js', status: 200, hasOldVersion: true },
      })

      await failInstall({ file: '/assets/main-abc.js', status: 200 })
      expect(captureMessage).toHaveBeenCalledTimes(1)
      await failInstall({ file: '/assets/other-abc.js', status: 503 })
      expect(captureMessage).toHaveBeenCalledTimes(2)
    })

    it('does not report a file the connection lost, however often', async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await failInstall({ file: '/assets/main-abc.js' })
      }
      expect(captureMessage).not.toHaveBeenCalled()
    })

    it('does not report anything while the site can not be reached', async () => {
      fetchSite.mockRejectedValue(new TypeError('Failed to fetch'))
      await failInstall({ file: '/assets/main-abc.js', status: 404 })
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      await failInstall({ file: '/assets/main-abc.js', status: 404 })
      expect(captureMessage).not.toHaveBeenCalled()
      expect(fetchSite).toHaveBeenCalledTimes(1)
    })

    it('does not report a version that a newer one is replacing', async () => {
      registration.installing = {}
      await failInstall({ file: '/assets/main-abc.js', status: 404 })
      expect(captureMessage).not.toHaveBeenCalled()
    })

    it('reports a failure with no known cause only once it keeps happening', async () => {
      await failInstall()
      await failInstall()
      updateFailures.handleInstallSuccess()
      await failInstall()
      await failInstall()
      expect(captureMessage).not.toHaveBeenCalled()

      await failInstall()
      await failInstall()
      expect(captureMessage).toHaveBeenCalledTimes(1)
      expect(captureMessage.mock.calls[0][1]).toMatchObject({
        extra: { file: 'unknown', failures: updateFailures.UNEXPLAINED_INSTALL_FAILURES },
      })
    })
  })

  describe('a registration', () => {
    async function failRegistration(error: unknown) {
      updateFailures.handleRegistrationFailure(error)
      await settle()
    }

    it('reports a script the server got wrong', async () => {
      fetchSite.mockResolvedValue(respond('text/html'))
      await failRegistration(new DOMException('The script has an unsupported MIME type', 'SecurityError'))
      expect(captureMessage).toHaveBeenCalledWith('The service worker could not be registered', {
        level: 'error',
        tags: { appUpdateFailure: 'registration' },
        extra: {
          error: 'SecurityError',
          detail: 'The script has an unsupported MIME type',
          status: 200,
          contentType: 'text/html',
        },
      })
    })

    it('reports a script that throws', async () => {
      await failRegistration(new TypeError('ServiceWorker script evaluation failed'))
      expect(captureMessage).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['a browser that refuses service workers', new DOMException('The operation is insecure.', 'SecurityError')],
      ['a download that would work now', new TypeError('An unknown error occurred when fetching the script.')],
    ])('does not report %s', async (_reason, error) => {
      await failRegistration(error)
      expect(captureMessage).not.toHaveBeenCalled()
    })

    it('does not report being offline', async () => {
      fetchSite.mockRejectedValue(new TypeError('Failed to fetch'))
      await failRegistration(new TypeError('An unknown error occurred when fetching the script.'))
      expect(captureMessage).not.toHaveBeenCalled()
    })
  })

  it('reports a takeover that stalled once, unless a newer version replaced it', () => {
    updateFailures.reportTakeoverStalled({ state: 'redundant' } as ServiceWorker)
    expect(captureMessage).not.toHaveBeenCalled()
    updateFailures.reportTakeoverStalled({ state: 'installed' } as ServiceWorker)
    updateFailures.reportTakeoverStalled(null)
    expect(captureMessage).toHaveBeenCalledTimes(1)
  })

  it('uses messages that the Sentry filters let through', async () => {
    updateFailures.reportTakeoverStalled(null)
    updateFailures.handleRegistrationFailure(new TypeError('ServiceWorker script evaluation failed'))
    updateFailures.handlePrecacheFailureMessage(
      new MessageEvent('message', { data: { type: 'PRECACHE_FAILED', file: '/a.js', status: 404 } }),
    )
    updateFailures.handleInstallFailure(
      { state: 'redundant' } as ServiceWorker,
      registration as unknown as ServiceWorkerRegistration,
    )
    await settle()
    expect(captureMessage).toHaveBeenCalledTimes(3)
    const { ignoreErrors = [] } = getAppSentryConfig({ app: 'main' }) ?? {}
    for (const [message] of captureMessage.mock.calls) {
      expect(filterIgnoredEvents({ message })).not.toBeNull()
      expect(ignoreErrors.some(pattern => (
        typeof pattern === 'string' ? message.includes(pattern) : (pattern as RegExp).test(message)
      ))).toBe(false)
    }
  })
})
