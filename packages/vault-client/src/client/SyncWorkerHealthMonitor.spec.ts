import {
  HeartbeatTimeoutError,
  sendPing,
  MAX_CONSECUTIVE_CRASHES,
  MAX_CONSECUTIVE_TIMEOUTS,
  SyncWorkerHealthMonitor,
} from './SyncWorkerHealthMonitor'
import { createFakeSink } from './__test__/fakeHost'

describe('sendPing', () => {
  let channel: MessageChannel

  beforeEach(() => {
    vi.useFakeTimers()
    channel = new MessageChannel()
  })

  afterEach(() => {
    channel.port1.close()
    channel.port2.close()
    vi.useRealTimers()
  })

  it('resolves on pong and cleans up event listeners', async () => {
    const removeListenerSpy = vi.spyOn(channel.port1, 'removeEventListener')
    channel.port2.onmessage = ev => {
      if (ev.data === 'ping') {
        channel.port2.postMessage('pong')
      }
    }

    const pingPromise = sendPing(channel.port1)
    await expect(pingPromise).resolves.toBeUndefined()
    expect(removeListenerSpy).toHaveBeenCalledWith('message', expect.any(Function))
    expect(removeListenerSpy).toHaveBeenCalledWith('messageerror', expect.any(Function))
  })

  it('rejects and cleans up event listeners on signal abort', async () => {
    const removeListenerSpy = vi.spyOn(channel.port1, 'removeEventListener')
    const controller = new AbortController()

    const pingPromise = sendPing(channel.port1, { signal: controller.signal })
    controller.abort(new Error('Worker crashed'))

    await expect(pingPromise).rejects.toThrow('Worker crashed')
    expect(removeListenerSpy).toHaveBeenCalledWith('message', expect.any(Function))
    expect(removeListenerSpy).toHaveBeenCalledWith('messageerror', expect.any(Function))
  })

  it('rejects immediately if signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('Already aborted'))

    const addListenerSpy = vi.spyOn(channel.port1, 'addEventListener')
    const pingPromise = sendPing(channel.port1, { signal: controller.signal })

    await expect(pingPromise).rejects.toThrow('Already aborted')
    expect(addListenerSpy).not.toHaveBeenCalled()
  })

  it('rejects and cleans up on timeout', async () => {
    const removeListenerSpy = vi.spyOn(channel.port1, 'removeEventListener')
    const pingPromise = sendPing(channel.port1, { timeoutMs: 5000 })

    vi.advanceTimersByTime(5000)

    await expect(pingPromise).rejects.toMatchObject({
      name: 'AbortError',
      cause: expect.any(HeartbeatTimeoutError),
    })
    expect(removeListenerSpy).toHaveBeenCalledWith('message', expect.any(Function))
  })

  it('rejects and cleans up on messageerror', async () => {
    const listeners: Record<string, ((ev: any) => void)[]> = {}
    const mockPort = {
      postMessage: vi.fn(),
      start: vi.fn(),
      addEventListener: vi.fn((event: string, handler: (ev: any) => void) => {
        if (!listeners[event]) listeners[event] = []
        listeners[event].push(handler)
      }),
      removeEventListener: vi.fn((event: string, handler: (ev: any) => void) => {
        if (listeners[event]) {
          listeners[event] = listeners[event].filter(h => h !== handler)
        }
      }),
    } as unknown as MessagePort

    const pingPromise = sendPing(mockPort)
    listeners['messageerror']?.forEach(fn => fn(new Event('messageerror')))

    await expect(pingPromise).rejects.toThrow('MessagePort error')
    expect(mockPort.removeEventListener).toHaveBeenCalledWith('message', expect.any(Function))
    expect(mockPort.removeEventListener).toHaveBeenCalledWith('messageerror', expect.any(Function))
  })

  it('rejects and cleans up when postMessage throws', async () => {
    const removeListenerSpy = vi.spyOn(channel.port1, 'removeEventListener')
    vi.spyOn(channel.port1, 'postMessage').mockImplementation(() => {
      throw new Error('Port closed')
    })

    const pingPromise = sendPing(channel.port1)

    await expect(pingPromise).rejects.toThrow('Port closed')
    expect(removeListenerSpy).toHaveBeenCalledWith('message', expect.any(Function))
  })
})

describe('SyncWorkerHealthMonitor', () => {
  let mockWorker: any
  let healthMonitor: SyncWorkerHealthMonitor
  let sink: ReturnType<typeof createFakeSink>

  beforeEach(() => {
    vi.useFakeTimers()
    sink = createFakeSink()
    healthMonitor = new SyncWorkerHealthMonitor({
      setSyncStatus: sink.setSyncStatus,
      setSyncWarning: message => (message === null ? sink.clearSyncWarning() : sink.setSyncWarning(message)),
      setFatalError: sink.setFatalError,
    })
    healthMonitor.resetCrashMetrics()
    const listeners: Record<string, ((ev: any) => void)[]> = {}
    mockWorker = {
      terminate: vi.fn(),
      addEventListener: vi.fn((event: string, handler: (ev: any) => void) => {
        if (!listeners[event]) listeners[event] = []
        listeners[event].push(handler)
      }),
      removeEventListener: vi.fn((event: string, handler: (ev: any) => void) => {
        if (listeners[event]) {
          listeners[event] = listeners[event].filter(h => h !== handler)
        }
      }),
      dispatchEvent: vi.fn((event: any) => {
        const handlers = listeners[event.type] || []
        handlers.forEach(h => h(event))
        return true
      }),
    }
  })

  afterEach(() => {
    healthMonitor.stopWorkerHeartbeat()
    vi.useRealTimers()
  })

  it('keeps worker alive when pingPort replies with pong', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()
    channel.port2.onmessage = ev => {
      if (ev.data === 'ping') {
        channel.port2.postMessage('pong')
      }
    }

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s interval + small margin
    await vi.advanceTimersByTimeAsync(15100)
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()

    // Advance another 15s
    await vi.advanceTimersByTimeAsync(15100)
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()

    channel.port1.close()
    channel.port2.close()
  })

  it('triggers crash handling after consecutive heartbeat timeouts (2-stage progressive confirmation)', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()
    // Intentionally do not respond to ping

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s interval (ping sent) + 29s (timeout is 30s) -> total 44s
    await vi.advanceTimersByTimeAsync(44000)
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()

    // Advance remaining 1000ms -> total 45s (interval 15s + timeout 30s)
    // First timeout triggers warning/probe, not termination
    await vi.advanceTimersByTimeAsync(1000)
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()
    expect(sink.state.syncWarning).toBe('Sync connection is slow. Checking...')

    // Advance another 45s (15s interval + 30s timeout) -> total 90s (2nd consecutive timeout)
    await vi.advanceTimersByTimeAsync(45000)
    expect(onCrash.mock.calls).toEqual([[true]])
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1)
    expect(sink.state.syncStatus).toBe('connecting')

    channel.port1.close()
    channel.port2.close()
  })

  it('handles worker error events as crash', async () => {
    const onCrash = vi.fn()
    const channel = new MessageChannel()

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    mockWorker.dispatchEvent(new ErrorEvent('error', { message: 'Worker crashed' }))
    expect(onCrash.mock.calls).toEqual([[true]])
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1)

    channel.port1.close()
    channel.port2.close()
  })

  it('aborts in-flight ping and prevents secondary crash handling when worker crashes during ping', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()
    const removeListenerSpy = vi.spyOn(channel.port1, 'removeEventListener')

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s so ping is sent and in flight
    await vi.advanceTimersByTimeAsync(15000)
    expect(onCrash).not.toHaveBeenCalled()

    // Worker crashes while ping is in flight
    mockWorker.dispatchEvent(new ErrorEvent('error', { message: 'Worker crashed mid-ping' }))
    expect(onCrash).toHaveBeenCalledTimes(1)
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1)

    // Listeners on pingPort must be cleaned up once the aborted ping settles
    await vi.advanceTimersByTimeAsync(0)
    expect(removeListenerSpy).toHaveBeenCalledWith('message', expect.any(Function))
    expect(removeListenerSpy).toHaveBeenCalledWith('messageerror', expect.any(Function))

    // Advance 45s (past the 30s heartbeat timeout)
    await vi.advanceTimersByTimeAsync(45000)
    // Must NOT trigger onCrash a second time
    expect(onCrash).toHaveBeenCalledTimes(1)

    channel.port1.close()
    channel.port2.close()
  })

  it('cleans up in-flight ping and listeners when stopWorkerHeartbeat is called', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()
    const removeListenerSpy = vi.spyOn(channel.port1, 'removeEventListener')

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s to start ping
    await vi.advanceTimersByTimeAsync(15000)

    // Stop heartbeat while ping is in flight
    healthMonitor.stopWorkerHeartbeat()
    await vi.advanceTimersByTimeAsync(0)

    // Verify listeners were cleaned up
    expect(removeListenerSpy).toHaveBeenCalledWith('message', expect.any(Function))
    expect(removeListenerSpy).toHaveBeenCalledWith('messageerror', expect.any(Function))

    // Advance past timeout
    await vi.advanceTimersByTimeAsync(45000)
    expect(onCrash).not.toHaveBeenCalled()

    channel.port1.close()
    channel.port2.close()
  })

  it('bypasses crash if worker activity was recently observed', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s so ping is sent
    await vi.advanceTimersByTimeAsync(15000)

    // Advance 25s (total 40s). Worker emits an event (activity observed)
    await vi.advanceTimersByTimeAsync(25000)
    healthMonitor.recordActivity()

    // Advance remaining 5s (total 45s, ping times out)
    await vi.advanceTimersByTimeAsync(5000)

    // The timeout isn't even a missed ping, because activity was recorded within the 30s timeout window
    expect(sink.setSyncWarning).not.toHaveBeenCalled()
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()

    channel.port1.close()
    channel.port2.close()
  })

  it('recovers and clears warning when pong arrives after an initial missed ping', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // First ping times out at 45s
    await vi.advanceTimersByTimeAsync(45000)
    expect(sink.state.syncWarning).toBe('Sync connection is slow. Checking...')
    expect(onCrash).not.toHaveBeenCalled()

    // Setup pong response for the second ping
    channel.port2.onmessage = ev => {
      if (ev.data === 'ping') {
        channel.port2.postMessage('pong')
      }
    }

    // Advance to next heartbeat interval (15s)
    await vi.advanceTimersByTimeAsync(15000)

    // Warning should be cleared on pong, worker not crashed
    expect(sink.state.syncWarning).toBeNull()
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()

    channel.port1.close()
    channel.port2.close()
  })

  it('skips heartbeat initiation when document.visibilityState is hidden', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()
    const postMessageSpy = vi.spyOn(channel.port1, 'postMessage')

    const originalVisibilityState = document.visibilityState
    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    })

    try {
      healthMonitor.setupWorkerHealthCheck({
        worker: mockWorker,
        pingPort: channel.port1,
        isCurrentWorker: () => true,
        onCrash,
      })

      // Advance past multiple heartbeat intervals
      await vi.advanceTimersByTimeAsync(45000)
      expect(postMessageSpy).not.toHaveBeenCalled()
      expect(onCrash).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(document, 'visibilityState', {
        value: originalVisibilityState,
        configurable: true,
      })
      channel.port1.close()
      channel.port2.close()
    }
  })

  it('detects sleep/timer throttling and discards stale ping without crashing', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s to initiate ping
    await vi.advanceTimersByTimeAsync(15000)

    // Simulate system sleep/wake jump: system clock jumps forward by 60s while asleep
    vi.setSystemTime(Date.now() + 60000)
    await vi.advanceTimersByTimeAsync(30000)

    // The aborted ping must not count as missed, let alone terminate the worker
    expect(sink.setSyncWarning).not.toHaveBeenCalled()
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()

    channel.port1.close()
    channel.port2.close()
  })

  it('does not overwrite new ping state when old ping aborts', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s to initiate Ping 1
    await vi.advanceTimersByTimeAsync(15000)

    // Simulate replacing the active controller (e.g. new ping initiated while old unwinds)
    const oldController = (healthMonitor as any).activePingAbortController
    expect(oldController).toBeInstanceOf(AbortController)
    const newController = new AbortController()
    ;(healthMonitor as any).activePingAbortController = newController

    // Abort the old controller
    oldController.abort(new Error('System sleep detected'))

    // Allow microtasks to run (old ping's catch/finally)
    await Promise.resolve()
    await Promise.resolve()

    // The old ping's finally block must NOT have cleared the new ping
    expect((healthMonitor as any).activePingAbortController).toBe(newController)

    // Cleaning up
    ;(healthMonitor as any).activePingAbortController = null

    channel.port1.close()
    channel.port2.close()
  })

  it('prevents concurrent pings on port and spurious crash following sleep detection', async () => {
    const onCrash = vi.fn()

    const channel = new MessageChannel()
    const postMessageSpy = vi.spyOn(channel.port1, 'postMessage')

    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })

    // Advance 15s to send Ping 1
    await vi.advanceTimersByTimeAsync(15000)
    expect(postMessageSpy).toHaveBeenCalledTimes(1)

    // Simulate system sleep: clock jumps forward by 60s
    vi.setSystemTime(Date.now() + 60000)

    // Advance 15s: sleep detected, Ping 1 aborted and discarded
    await vi.advanceTimersByTimeAsync(15000)
    // No new ping should be sent during the sleep detection tick
    expect(postMessageSpy).toHaveBeenCalledTimes(1)

    // Advance 15s to next interval: Ping 2 is sent
    await vi.advanceTimersByTimeAsync(15000)
    expect(postMessageSpy).toHaveBeenCalledTimes(2)

    // Advance 5s (ping 2 still in flight, less than interval/timeout)
    await vi.advanceTimersByTimeAsync(5000)
    // No concurrent ping should be dispatched while Ping 2 is in flight
    expect(postMessageSpy).toHaveBeenCalledTimes(2)

    // Worker responds to Ping 2 with 'pong'
    channel.port2.postMessage('pong')
    await vi.advanceTimersByTimeAsync(100)

    expect(sink.setSyncWarning).not.toHaveBeenCalled()
    expect(onCrash).not.toHaveBeenCalled()
    expect(mockWorker.terminate).not.toHaveBeenCalled()

    channel.port1.close()
    channel.port2.close()
  })

  it('differentiates explicit error vs timeout in crash limits', () => {
    // 1. Explicit errors halt after MAX_CONSECUTIVE_CRASHES (3)
    healthMonitor.resetCrashMetrics()
    for (let i = 1; i < MAX_CONSECUTIVE_CRASHES; i++) {
      const onCrash = vi.fn()
      const channel = new MessageChannel()
      healthMonitor.setupWorkerHealthCheck({
        worker: mockWorker,
        pingPort: channel.port1,
        isCurrentWorker: () => true,
        onCrash,
      })
      mockWorker.dispatchEvent(new ErrorEvent('error', { message: 'Explicit crash' }))
      expect(onCrash).toHaveBeenCalledWith(true)
      channel.port1.close()
      channel.port2.close()
    }
    const finalOnCrash = vi.fn()
    const finalErrorChannel = new MessageChannel()
    healthMonitor.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: finalErrorChannel.port1,
      isCurrentWorker: () => true,
      onCrash: finalOnCrash,
    })
    mockWorker.dispatchEvent(new ErrorEvent('error', { message: 'Explicit crash' }))
    expect(finalOnCrash).toHaveBeenCalledWith(false)
    expect(sink.state.syncStatus).toBe('dead')
    finalErrorChannel.port1.close()
    finalErrorChannel.port2.close()

    // 2. Timeouts allow up to MAX_CONSECUTIVE_TIMEOUTS (5)
    healthMonitor.resetCrashMetrics()
    Object.assign(sink.state, { syncStatus: 'idle', fatalError: null })
    const onTimeout = vi.fn()
    for (let i = 1; i < MAX_CONSECUTIVE_TIMEOUTS; i += 1) {
      healthMonitor.handleWorkerCrash({ worker: mockWorker, onCrash: onTimeout, isTimeout: true })
      expect(onTimeout).toHaveBeenLastCalledWith(true)
    }
    healthMonitor.handleWorkerCrash({ worker: mockWorker, onCrash: onTimeout, isTimeout: true })
    expect(onTimeout).toHaveBeenLastCalledWith(false)
    expect(sink.state.syncStatus).toBe('dead')
    expect(sink.state.fatalError).toContain('became unresponsive')
  })
})

describe('repeated heartbeat timeouts', () => {
  /** Longer than it takes to confirm a hang: two missed pings */
  const HANG_MS = 90000
  let monitor: SyncWorkerHealthMonitor
  let sink: ReturnType<typeof createFakeSink>
  let onCrash: ReturnType<typeof vi.fn<(willRestart?: boolean) => void>>
  let channels: MessageChannel[]

  /** Watches a new worker, as each restart does */
  const watchWorker = ({ answers }: { answers: boolean }) => {
    const channel = new MessageChannel()
    channels.push(channel)
    if (answers) {
      channel.port2.onmessage = () => channel.port2.postMessage('pong')
    }
    monitor.setupWorkerHealthCheck({
      worker: { terminate: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as Worker,
      pingPort: channel.port1,
      isCurrentWorker: () => true,
      onCrash,
    })
    return channel
  }

  const hangWorkers = async (count: number) => {
    for (let i = 0; i < count; i += 1) {
      watchWorker({ answers: false })
      // Starting a worker records activity, which mustn't reset the count
      monitor.recordActivity()
      await vi.advanceTimersByTimeAsync(HANG_MS)
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    sink = createFakeSink()
    monitor = new SyncWorkerHealthMonitor({
      setSyncStatus: sink.setSyncStatus,
      setSyncWarning: vi.fn(),
      setFatalError: sink.setFatalError,
    })
    onCrash = vi.fn<(willRestart?: boolean) => void>()
    channels = []
  })

  afterEach(() => {
    monitor.stopWorkerHeartbeat()
    channels.forEach(channel => {
      channel.port1.close()
      channel.port2.close()
    })
    vi.useRealTimers()
  })

  it('halts once every restarted worker has hung', async () => {
    await hangWorkers(MAX_CONSECUTIVE_TIMEOUTS)

    expect(onCrash.mock.calls).toEqual([[true], [true], [true], [true], [false]])
    expect(sink.state.syncStatus).toBe('dead')
    expect(sink.state.fatalError).toContain('became unresponsive')
  })

  it('starts counting again once a worker answers a ping', async () => {
    await hangWorkers(MAX_CONSECUTIVE_TIMEOUTS - 1)

    const channel = watchWorker({ answers: true })
    await vi.advanceTimersByTimeAsync(20000)
    channel.port2.onmessage = null
    await vi.advanceTimersByTimeAsync(HANG_MS)

    expect(onCrash).toHaveBeenCalledTimes(MAX_CONSECUTIVE_TIMEOUTS)
    expect(onCrash).toHaveBeenLastCalledWith(true)
    expect(sink.state.fatalError).toBeNull()
  })
})

describe('SyncWorkerHealthMonitor class', () => {
  const createReporter = () => ({ setSyncStatus: vi.fn(), setSyncWarning: vi.fn(), setFatalError: vi.fn() })

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('maintains independent mutable state across instances', () => {
    const monitor1 = new SyncWorkerHealthMonitor(createReporter())
    const monitor2 = new SyncWorkerHealthMonitor(createReporter())

    const worker = { terminate: vi.fn() } as any
    const onCrash1 = vi.fn()
    const onCrash2 = vi.fn()

    for (let i = 0; i < MAX_CONSECUTIVE_CRASHES; i += 1) {
      monitor1.handleWorkerCrash({ worker, onCrash: onCrash1 })
    }
    monitor2.handleWorkerCrash({ worker, onCrash: onCrash2 })

    // monitor1 reached its crash limit; monitor2's count is separate
    expect(onCrash1).toHaveBeenLastCalledWith(false)
    expect(onCrash2).toHaveBeenLastCalledWith(true)
  })

  it('stops and cleans up instance heartbeat without affecting other instances', () => {
    const monitor1 = new SyncWorkerHealthMonitor(createReporter())
    const monitor2 = new SyncWorkerHealthMonitor(createReporter())

    const channel1 = new MessageChannel()
    const channel2 = new MessageChannel()

    const mockWorker = {
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as any

    monitor1.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel1.port1,
      isCurrentWorker: () => true,
      onCrash: vi.fn(),
    })

    monitor2.setupWorkerHealthCheck({
      worker: mockWorker,
      pingPort: channel2.port1,
      isCurrentWorker: () => true,
      onCrash: vi.fn(),
    })

    // Stopping monitor1 should clean up monitor1 listeners without touching monitor2
    monitor1.stopWorkerHeartbeat()
    expect(mockWorker.removeEventListener).toHaveBeenCalledTimes(2)

    monitor2.stopWorkerHeartbeat()
    expect(mockWorker.removeEventListener).toHaveBeenCalledTimes(4)

    channel1.port1.close()
    channel1.port2.close()
    channel2.port1.close()
    channel2.port2.close()
  })
})
