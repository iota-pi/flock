import type { Mock } from 'vitest'
import type { ItemId, SyncLogMessage } from '@vault/shared'
import { createLogExchange, type LogExchange, type LogExchangeDeps } from './LogExchange'
import { SyncPoller, type SyncPollerDeps } from './SyncPoller'
import { SyncSessionState } from './SyncSessionState'
import { AuthError } from './SyncApiClient'
import { AbortError } from '../utils/abort'

type AnyMock = Mock<(...args: any[]) => any>

const ITEM = 'item-1' as ItemId
const MESSAGE: SyncLogMessage = { itemId: ITEM, encryptedMessage: { iv: 'iv', cipher: 'cipher', kver: '1' } }

function response(overrides: Record<string, unknown> = {}) {
  return { pushResults: [], entries: [], hasMore: false, serverNow: 1000, ...overrides }
}

describe('SyncPoller', () => {
  let session: SyncSessionState
  let puller: {
    cursor: number
    recordOwnPushes: AnyMock
    isCaughtUp: boolean
    onCatchUpSynced: AnyMock
    dropPageIfBehind: AnyMock
    process: AnyMock
  }
  let outbox: { pushPending: AnyMock }
  let reconciler: { runDue: AnyMock }
  let apiClient: { pollLog: AnyMock }
  let manifestSync: { sync: AnyMock; runDue: AnyMock }
  let snapshots: { pushDue: AnyMock }
  let exchange: LogExchange
  let poller: SyncPoller

  beforeEach(() => {
    session = new SyncSessionState()
    puller = {
      cursor: 7,
      recordOwnPushes: vi.fn(),
      isCaughtUp: true,
      onCatchUpSynced: vi.fn(() => { puller.isCaughtUp = true }),
      dropPageIfBehind: vi.fn().mockReturnValue(false),
      process: vi.fn().mockResolvedValue(undefined),
    }
    outbox = { pushPending: vi.fn().mockResolvedValue(false) }
    reconciler = { runDue: vi.fn().mockResolvedValue(undefined) }
    apiClient = { pollLog: vi.fn().mockResolvedValue(response()) }
    manifestSync = { sync: vi.fn().mockResolvedValue({}), runDue: vi.fn().mockResolvedValue(null) }
    snapshots = { pushDue: vi.fn().mockResolvedValue(undefined) }
    exchange = createLogExchange({
      accountId: 'account-1',
      session,
      puller: puller as unknown as LogExchangeDeps['puller'],
      apiClient,
    })
    poller = new SyncPoller({
      session,
      puller: puller as unknown as SyncPollerDeps['puller'],
      exchange,
      outbox,
      reconciler,
      manifestSync,
      snapshots,
    })
  })

  it('does nothing unless the session may sync', async () => {
    session.setOnline(false)

    expect(await poller.executePoll()).toBe('no-poll')
    expect(apiClient.pollLog).not.toHaveBeenCalled()
  })

  it('pushes and reads the log, runs the manifest sync that is due, then heals and uploads snapshots', async () => {
    const order: string[] = []
    outbox.pushPending.mockImplementation(async () => { order.push('push') })
    apiClient.pollLog.mockImplementation(async () => {
      order.push('pollLog')
      return response()
    })
    manifestSync.runDue.mockImplementation(async () => { order.push('manifest') })
    reconciler.runDue.mockImplementation(async () => { order.push('heal') })
    snapshots.pushDue.mockImplementation(async () => { order.push('snapshots') })

    expect(await poller.executePoll()).toBe('success')

    expect(order).toEqual(['push', 'pollLog', 'manifest', 'heal', 'snapshots'])
    expect(manifestSync.sync).not.toHaveBeenCalled()
    expect(apiClient.pollLog).toHaveBeenCalledWith(
      { account: 'account-1', push: [], after: 7 },
      { signal: expect.any(AbortSignal) },
    )
  })

  it('uploads snapshots with the poll\'s signal, so aborting the poll aborts them', async () => {
    const controller = new AbortController()

    await poller.executePoll(controller.signal)

    expect(snapshots.pushDue).toHaveBeenCalledWith(controller.signal)
  })

  it('runs the manifest syncs with the poll signal, so aborting the poll aborts them', async () => {
    const controller = new AbortController()

    puller.isCaughtUp = false

    await poller.executePoll(controller.signal)

    expect(manifestSync.sync).toHaveBeenCalledExactlyOnceWith('now', controller.signal)
    expect(manifestSync.runDue).toHaveBeenCalledExactlyOnceWith(controller.signal)
  })

  // Rule 4: reporting success would reset backoff
  it('fails the poll, without uploading snapshots, when the manifest sync throws', async () => {
    manifestSync.runDue.mockRejectedValue(new Error('Network down'))

    expect(await poller.executePoll()).toBe('failure')

    expect(snapshots.pushDue).not.toHaveBeenCalled()
  })

  it('reports an expired session from the manifest sync as an auth failure', async () => {
    manifestSync.runDue.mockRejectedValue(new AuthError('expired'))

    expect(await poller.executePoll()).toBe('auth-failure')
  })

  it('reads the log only once when a push already did', async () => {
    outbox.pushPending.mockImplementation(async (signal: AbortSignal) => {
      await exchange([MESSAGE], async () => {}, signal)
      return true
    })

    await poller.executePoll()

    expect(apiClient.pollLog).toHaveBeenCalledTimes(1)
    expect(puller.process).toHaveBeenCalledTimes(1)
  })

  describe('rule 4: a poll reports failure if anything threw', () => {
    it.each([
      ['the push', () => outbox.pushPending],
      ['the request', () => apiClient.pollLog],
      ['processing the page', () => puller.process],
      ['healing', () => reconciler.runDue],
      ['uploading snapshots', () => snapshots.pushDue],
    ])('%s failing', async (_name, getStep) => {
      getStep().mockRejectedValue(new Error('failed'))

      expect(await poller.executePoll()).toBe('failure')
    })

    it('reports an auth failure apart', async () => {
      apiClient.pollLog.mockRejectedValue({ data: { httpStatus: 401, code: 'UNAUTHORIZED' }, message: 'UNAUTHORIZED' })

      expect(await poller.executePoll()).toBe('auth-failure')
    })

    // So an expired session pauses snapshot uploads with polling, rather than leaving them to retry alone
    it('reports an auth failure while uploading snapshots apart', async () => {
      snapshots.pushDue.mockRejectedValue({ data: { httpStatus: 401, code: 'UNAUTHORIZED' }, message: 'UNAUTHORIZED' })

      expect(await poller.executePoll()).toBe('auth-failure')
    })

    it.each([
      ['a storage transaction the browser aborted', () => new DOMException('The transaction was aborted', 'AbortError')],
      ['a lookup that timed out', () => new AbortError()],
      ['an error caused by one', () => new Error('Saving failed', { cause: new DOMException('Aborted', 'AbortError') })],
    ])('reports %s as a failure while the poll itself is live', async (_name, createError) => {
      manifestSync.runDue.mockRejectedValue(createError())

      expect(await poller.executePoll()).toBe('failure')
    })

    it.each([
      ['its signal aborts', (controller: AbortController) => controller.abort()],
      ['the device goes offline', () => session.setOnline(false)],
      ['the session shuts down', () => session.markShutdown()],
    ])('reports no poll when %s while a phase runs, whatever the phase throws', async (_name, cancel) => {
      const controller = new AbortController()
      manifestSync.runDue.mockImplementation(async () => {
        cancel(controller)
        throw new Error('failed')
      })

      expect(await poller.executePoll(controller.signal)).toBe('no-poll')
    })

    it('reports an aborted poll as no poll', async () => {
      const controller = new AbortController()
      controller.abort()

      expect(await poller.executePoll(controller.signal)).toBe('no-poll')
    })

    it('stops before it pushes or reads when a shutdown makes catch-up throw', async () => {
      puller.isCaughtUp = false
      manifestSync.sync.mockImplementation(async () => {
        session.markShutdown()
        throw new AbortError()
      })

      expect(await poller.executePoll()).toBe('no-poll')

      expect(outbox.pushPending).not.toHaveBeenCalled()
      expect(apiClient.pollLog).not.toHaveBeenCalled()
      expect(snapshots.pushDue).not.toHaveBeenCalled()
    })
  })

  describe('catching up', () => {
    it('syncs the manifest before it pushes or reads, then tells the puller it has caught up', async () => {
      const order: string[] = []
      puller.isCaughtUp = false
      manifestSync.sync.mockImplementation(async () => { order.push('manifest') })
      puller.onCatchUpSynced.mockImplementation(() => {
        order.push('caught up')
        puller.isCaughtUp = true
      })
      outbox.pushPending.mockImplementation(async () => { order.push('push') })

      expect(await poller.executePoll()).toBe('success')

      expect(order).toEqual(['manifest', 'caught up', 'push'])
    })

    // Rule 4: the poll fails and backs off, and the device is still behind, so the next one tries again
    it('fails the poll without reading the log when the manifest sync throws', async () => {
      puller.isCaughtUp = false
      manifestSync.sync.mockRejectedValue(new Error('Catching up needs the manifest'))

      expect(await poller.executePoll()).toBe('failure')

      expect(puller.onCatchUpSynced).not.toHaveBeenCalled()
      expect(apiClient.pollLog).not.toHaveBeenCalled()
    })

    describe('when the response shows the device is behind after all', () => {
      const page = response({ serverNow: 5000 })

      beforeEach(() => {
        apiClient.pollLog.mockResolvedValue(page)
        puller.dropPageIfBehind.mockImplementation(() => {
          puller.isCaughtUp = false
          return true
        })
      })

      it('drops the page and catches up before anything uploads', async () => {
        const order: string[] = []
        manifestSync.sync.mockImplementation(async () => { order.push('manifest') })
        snapshots.pushDue.mockImplementation(async () => { order.push('snapshots') })

        expect(await poller.executePoll()).toBe('success')

        expect(puller.dropPageIfBehind).toHaveBeenCalledWith(page)
        expect(puller.process).not.toHaveBeenCalled()
        expect(puller.onCatchUpSynced).toHaveBeenCalledTimes(1)
        expect(order).toEqual(['manifest', 'snapshots'])
      })

      it('uploads nothing when it can\'t catch up', async () => {
        manifestSync.sync.mockRejectedValue(new Error('Catching up needs the manifest'))

        expect(await poller.executePoll()).toBe('failure')

        expect(snapshots.pushDue).not.toHaveBeenCalled()
      })
    })
  })
})
