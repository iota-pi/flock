import { AbortError, untilAborted, withTimeout } from '../utils/abort'
import { createLogger } from '../utils/logger'
import type { WorkerFailure } from './workerLifecycleState'

const log = createLogger('SyncWorkerHealthMonitor')

const HEARTBEAT_INTERVAL_MS = 15000
const HEARTBEAT_TIMEOUT_MS = 30000
/** A gap between ticks longer than this means the system slept or throttled the timer */
const SLEEP_THRESHOLD_MS = HEARTBEAT_INTERVAL_MS * 2.5
const MAX_MISSED_PINGS = 2

/** The worker didn't answer a ping in time */
class HeartbeatTimeoutError extends AbortError {
  constructor() {
    super('Heartbeat timeout')
    this.name = 'HeartbeatTimeoutError'
  }
}

export interface HealthCheckOptions {
  worker: Worker
  /** Resolves once the worker answers */
  ping: () => Promise<void>
  isCurrentWorker: () => boolean
  /** The worker missed a ping (true), or has shown it's alive since (false) */
  onSlowChange: (slow: boolean) => void
  onPingAnswered: () => void
  /** The worker crashed or hung. The monitor has stopped watching it. */
  onFailed: (failure: WorkerFailure) => void
}

/**
 * Notices when a ready worker crashes or hangs. What to do about it is up to `transitionLifecycle`.
 */
export class SyncWorkerHealthMonitor {
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  /** Aborts the ping in flight. Set exactly while there is one. */
  private activePingAbortController: AbortController | null = null
  private cleanupCurrentWorkerListeners: (() => void) | null = null
  private onSlowChange: ((slow: boolean) => void) | null = null
  private lastWorkerActivityTime = 0
  private consecutiveMissedPings = 0
  private lastTickTime = 0

  recordActivity = (): void => {
    this.lastWorkerActivityTime = Date.now()
    if (this.consecutiveMissedPings > 0) {
      this.consecutiveMissedPings = 0
      this.onSlowChange?.(false)
    }
  }

  stopWorkerHeartbeat = (): void => {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.activePingAbortController !== null) {
      this.activePingAbortController.abort(new Error('Heartbeat stopped'))
      this.activePingAbortController = null
    }
    if (this.cleanupCurrentWorkerListeners !== null) {
      this.cleanupCurrentWorkerListeners()
      this.cleanupCurrentWorkerListeners = null
    }
    this.consecutiveMissedPings = 0
  }

  setupWorkerHealthCheck = ({
    worker,
    ping,
    isCurrentWorker,
    onSlowChange,
    onPingAnswered,
    onFailed,
  }: HealthCheckOptions): void => {
    this.stopWorkerHeartbeat()
    this.onSlowChange = onSlowChange

    const fail = (failure: WorkerFailure) => {
      if (!isCurrentWorker()) return
      this.stopWorkerHeartbeat()
      onFailed(failure)
    }

    const errorHandler = (description: string) => (event: Event) => {
      log.error(`Web worker ${description}:`, event)
      fail('crash')
    }
    const handleError = errorHandler('error')
    const handleMsgError = errorHandler('message error')

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        this.lastTickTime = Date.now()
      }
    }

    worker.addEventListener('error', handleError)
    worker.addEventListener('messageerror', handleMsgError)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    this.cleanupCurrentWorkerListeners = () => {
      worker.removeEventListener('error', handleError)
      worker.removeEventListener('messageerror', handleMsgError)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
    }

    this.lastTickTime = Date.now()
    this.lastWorkerActivityTime = Date.now()
    this.consecutiveMissedPings = 0

    this.heartbeatTimer = setInterval(async () => {
      if (!isCurrentWorker()) {
        this.stopWorkerHeartbeat()
        return
      }

      // 1. Tab visibility: skip heartbeat initiation if tab is backgrounded/hidden
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return
      }

      // 2. Sleep-wake / clock jump detection: if interval was delayed significantly, system slept or was throttled
      const now = Date.now()
      const timeSinceLastTick = now - this.lastTickTime
      this.lastTickTime = now

      if (timeSinceLastTick > SLEEP_THRESHOLD_MS) {
        log.warn(`Sleep/throttle detected (${timeSinceLastTick}ms elapsed since last tick). Discarding stale ping.`)
        this.activePingAbortController?.abort(new Error('System sleep detected'))
        this.consecutiveMissedPings = 0
        return
      }

      if (this.activePingAbortController !== null) {
        return
      }

      const abortController = new AbortController()
      this.activePingAbortController = abortController

      try {
        await withTimeout(HEARTBEAT_TIMEOUT_MS, signal => untilAborted(ping(), signal), {
          signal: abortController.signal,
          reason: new HeartbeatTimeoutError(),
        })

        // Ping succeeded
        onPingAnswered()
        this.recordActivity()
      } catch (error) {
        // Any other error means the ping was abandoned, or the worker closed or answered with an error
        if (!isCurrentWorker() || !(error instanceof HeartbeatTimeoutError)) {
          return
        }

        // Check if system sleep / clock jump occurred while ping was in flight
        const nowAfterPing = Date.now()
        if (nowAfterPing - this.lastTickTime > SLEEP_THRESHOLD_MS) {
          log.warn('Sleep/throttle detected during ping. Discarding timeout.')
          this.consecutiveMissedPings = 0
          return
        }

        // 3. Activity awareness: if worker emitted events recently, it is alive and functional
        const timeSinceActivity = Date.now() - this.lastWorkerActivityTime
        if (timeSinceActivity < HEARTBEAT_TIMEOUT_MS) {
          log.info(`Worker ping timed out but activity was observed ${timeSinceActivity}ms ago. Skipping crash.`)
          this.consecutiveMissedPings = 0
          return
        }

        // 4. Progressive confirmation before termination
        this.consecutiveMissedPings += 1
        if (this.consecutiveMissedPings < MAX_MISSED_PINGS) {
          log.warn(
            `Worker heartbeat missed (attempt ${this.consecutiveMissedPings}/${MAX_MISSED_PINGS}). Probing before termination...`
          )
          onSlowChange(true)
          return
        }

        log.error(`Worker heartbeat failed after ${this.consecutiveMissedPings} missed pings:`, error)
        fail('timeout')
      } finally {
        if (this.activePingAbortController === abortController) {
          this.activePingAbortController = null
        }
      }
    }, HEARTBEAT_INTERVAL_MS)
  }
}
