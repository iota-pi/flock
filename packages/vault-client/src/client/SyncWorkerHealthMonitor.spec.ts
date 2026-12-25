import type { Mock } from 'vitest'
import { AbortError } from '../utils/abort'
import { SyncWorkerHealthMonitor } from './SyncWorkerHealthMonitor'
import type { WorkerFailure } from './workerLifecycleState'

const neverAnswers = () => new Promise<void>(() => {})

/** A worker that only fires events */
function createWorker() {
  const target = new EventTarget()
  return Object.assign(target, {
    terminate: vi.fn(),
    addEventListener: vi.fn(target.addEventListener.bind(target)),
    removeEventListener: vi.fn(target.removeEventListener.bind(target)),
  }) as unknown as Worker
}

describe('SyncWorkerHealthMonitor', () => {
  let worker: Worker
  let monitor: SyncWorkerHealthMonitor
  let ping: Mock<() => Promise<void>>
  let onSlowChange: Mock<(slow: boolean) => void>
  let onPingAnswered: Mock<() => void>
  let onFailed: Mock<(failure: WorkerFailure) => void>

  const watch = (target = monitor, watched = worker) => {
    target.setupWorkerHealthCheck({
      worker: watched,
      ping,
      isCurrentWorker: () => true,
      onSlowChange,
      onPingAnswered,
      onFailed,
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    worker = createWorker()
    monitor = new SyncWorkerHealthMonitor()
    ping = vi.fn(neverAnswers)
    onSlowChange = vi.fn()
    onPingAnswered = vi.fn()
    onFailed = vi.fn()
  })

  afterEach(() => {
    monitor.stopWorkerHeartbeat()
    vi.useRealTimers()
  })

  it('reports each ping the worker answers, and no failure', async () => {
    ping.mockResolvedValue(undefined)
    watch()

    await vi.advanceTimersByTimeAsync(15100)
    expect(onPingAnswered).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15100)
    expect(onPingAnswered).toHaveBeenCalledTimes(2)
    expect(onSlowChange).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('reports a timeout once two pings in a row go unanswered', async () => {
    watch()

    // The first ping goes at 15s and times out at 45s
    await vi.advanceTimersByTimeAsync(44000)
    expect(onSlowChange).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(onSlowChange.mock.calls).toEqual([[true]])
    expect(onFailed).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(45000)
    expect(onFailed.mock.calls).toEqual([['timeout']])

    // It has stopped watching
    const pings = ping.mock.calls.length
    await vi.advanceTimersByTimeAsync(100000)
    expect(ping).toHaveBeenCalledTimes(pings)
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onPingAnswered).not.toHaveBeenCalled()
    // Closing the worker is up to whoever set up the check
    expect(worker.terminate).not.toHaveBeenCalled()
  })

  it.each(['error', 'messageerror'])('reports a crash when the worker fires %s', type => {
    watch()

    worker.dispatchEvent(new Event(type))
    worker.dispatchEvent(new Event(type))

    expect(onFailed.mock.calls).toEqual([['crash']])
    expect(worker.terminate).not.toHaveBeenCalled()
  })

  it('abandons the ping in flight when the worker crashes', async () => {
    watch()
    await vi.advanceTimersByTimeAsync(15000)
    expect(ping).toHaveBeenCalledTimes(1)

    worker.dispatchEvent(new ErrorEvent('error', { message: 'Worker crashed mid-ping' }))
    expect(onFailed.mock.calls).toEqual([['crash']])

    await vi.advanceTimersByTimeAsync(45000)
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onSlowChange).not.toHaveBeenCalled()
  })

  it('abandons the ping in flight and stops listening when stopped', async () => {
    watch()
    await vi.advanceTimersByTimeAsync(15000)

    monitor.stopWorkerHeartbeat()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(0)
    // Nor is the abandoned ping's timeout left behind
    expect(vi.getTimerCount()).toBe(0)

    worker.dispatchEvent(new Event('error'))
    await vi.advanceTimersByTimeAsync(45000)
    expect(ping).toHaveBeenCalledTimes(1)
    expect(onSlowChange).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it.each([
    ['its worker closed', new AbortError('Sync stopped before this finished')],
    ['the worker answered with an error', new Error('from the worker')],
  ])("doesn't count a ping that rejects because %s as missed", async (_, error) => {
    ping.mockRejectedValue(error)
    watch()

    await vi.advanceTimersByTimeAsync(200000)

    expect(ping.mock.calls.length).toBeGreaterThan(5)
    expect(onSlowChange).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it("doesn't count an unanswered ping as missed if the worker was active meanwhile", async () => {
    watch()
    await vi.advanceTimersByTimeAsync(40000)
    monitor.recordActivity()

    await vi.advanceTimersByTimeAsync(5000)

    expect(onSlowChange).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  let answerPing: () => void

  it.each([
    ['it answers a ping', () => answerPing()],
    ['it shows activity', () => monitor.recordActivity()],
  ])('says the worker is no longer slow once %s', async (_, recover) => {
    ping.mockImplementation(() => new Promise<void>(resolve => { answerPing = resolve }))
    watch()
    await vi.advanceTimersByTimeAsync(45000)
    expect(onSlowChange.mock.calls).toEqual([[true]])

    recover()
    await vi.advanceTimersByTimeAsync(0)

    expect(onSlowChange.mock.calls).toEqual([[true], [false]])
    expect(onFailed).not.toHaveBeenCalled()
  })

  it("doesn't ping while the page is hidden", async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    watch()

    await vi.advanceTimersByTimeAsync(45000)

    expect(ping).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('discards the ping in flight after the system slept', async () => {
    watch()
    await vi.advanceTimersByTimeAsync(15000)

    vi.setSystemTime(Date.now() + 60000)
    await vi.advanceTimersByTimeAsync(30000)

    expect(onSlowChange).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('sends one ping at a time, starting again on the tick after a sleep', async () => {
    watch()
    await vi.advanceTimersByTimeAsync(15000)
    expect(ping).toHaveBeenCalledTimes(1)

    // The next tick notices the sleep and abandons the ping, without sending another
    vi.setSystemTime(Date.now() + 60000)
    await vi.advanceTimersByTimeAsync(15000)
    expect(ping).toHaveBeenCalledTimes(1)

    let answer!: () => void
    ping.mockImplementationOnce(() => new Promise<void>(resolve => { answer = resolve }))
    await vi.advanceTimersByTimeAsync(15000)
    expect(ping).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(15000)
    expect(ping).toHaveBeenCalledTimes(2)

    answer()
    await vi.advanceTimersByTimeAsync(100)
    expect(onPingAnswered).toHaveBeenCalledTimes(1)
    expect(onSlowChange).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it("doesn't clear a newer ping when an old one is abandoned", async () => {
    watch()
    await vi.advanceTimersByTimeAsync(15000)

    const internals = monitor as unknown as { activePingAbortController: AbortController | null }
    const oldController = internals.activePingAbortController!
    const newController = new AbortController()
    internals.activePingAbortController = newController
    oldController.abort(new Error('System sleep detected'))
    await vi.advanceTimersByTimeAsync(0)

    expect(internals.activePingAbortController).toBe(newController)
  })

  it('stops without affecting another monitor', () => {
    const other = new SyncWorkerHealthMonitor()
    const otherWorker = createWorker()
    watch()
    watch(other, otherWorker)

    monitor.stopWorkerHeartbeat()
    worker.dispatchEvent(new Event('error'))
    expect(onFailed).not.toHaveBeenCalled()

    otherWorker.dispatchEvent(new Event('error'))
    expect(onFailed.mock.calls).toEqual([['crash']])
  })
})
