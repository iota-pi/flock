import * as Comlink from 'comlink'

import type { SyncApi } from '../worker/syncProtocol'
import type { ClientEvent } from '../worker/SyncEventHub'
import type { SyncStatus } from '../shared/types'
import { exportKeyringData } from '../keys/vault'
import { getVaultSession } from '../keys/session'
import { SyncWorkerHealthMonitor } from './SyncWorkerHealthMonitor'
import { getOnlineState } from '../utils/onlineStatus'
import { clearAccountLocalData } from './localDataCleanup'
import { RetryTimer } from '../utils/RetryTimer'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { createLogger } from '../utils/logger'
import { AbortError, checkAlive, untilAborted, withTimeout } from '../utils/abort'
import { fireAndForget } from '../utils/fireAndForget'
import { isActiveTabTakenError } from '../shared/activeTab'
import { noopTelemetry, type SyncTelemetry } from './host'
import { takeOverActiveTab, waitForActiveTab } from './takeOverActiveTab'
import {
  INITIAL_LIFECYCLE_STATE,
  isCurrentRun,
  isPending,
  phaseAccountId,
  transitionLifecycle,
  type HaltReason,
  type LifecycleEffect,
  type LifecycleEvent,
  type LifecycleState,
} from './workerLifecycleState'

const log = createLogger('WorkerLifecycleManager')

/** What the app is told when sync gives up on the worker */
const HALTED_REPORTS: Record<HaltReason, { message: string; status: SyncStatus }> = {
  start: { message: 'Unable to start sync. Please refresh the page.', status: 'offline' },
  crash: { message: 'Sync worker crashed repeatedly. Please refresh the page to try again.', status: 'dead' },
  timeout: {
    message: 'Sync worker became unresponsive repeatedly. Please refresh the page to try again.',
    status: 'dead',
  },
}

/** The worker never ran, because its script (or one that imports) couldn't be loaded */
class WorkerLoadError extends Error {
  constructor() {
    super("The sync worker's script could not be loaded")
    this.name = 'WorkerLoadError'
  }
}

/** The worker closed before it answered a call, so whether it did what the call asked isn't known */
export class WorkerClosedError extends AbortError {
  constructor() {
    super('Sync stopped before this finished')
    this.name = 'WorkerClosedError'
  }
}

/**
 * The worker's API, with every call rejecting once `closed` aborts. Comlink only settles a call when its
 * reply arrives, so one that a terminated worker hadn't answered would never settle.
 */
function untilClosed(api: SyncApi, closed: AbortSignal): SyncApi {
  return new Proxy(api, {
    get(target, name) {
      // Only the API's methods are here. In particular, a `then` would make this look like a promise.
      if (typeof name !== 'string' || name === 'then') return undefined
      return async (...args: unknown[]) => {
        checkAlive(closed)
        const method = target[name as keyof SyncApi] as (...a: unknown[]) => Promise<unknown>
        return untilAborted(method(...args), closed)
      }
    },
  })
}

/** A running sync worker with its Comlink API and the event channel from it */
class WorkerSession {
  /** Its calls reject with a `WorkerClosedError` if the session closes before the worker answers */
  readonly api: SyncApi
  private readonly closed = new AbortController()
  private readonly eventChannel = new MessageChannel()

  constructor(readonly worker: Worker, onEvent: (event: ClientEvent) => void) {
    this.api = untilClosed(Comlink.wrap<SyncApi>(worker), this.closed.signal)
    try {
      this.eventChannel.port1.onmessage = ev => {
        onEvent(ev.data as ClientEvent)
      }
      this.eventChannel.port1.start()
      worker.postMessage({ type: 'EVENT_PORT', port: this.eventChannel.port2 }, [this.eventChannel.port2])
    } catch (error) {
      this.close()
      throw error
    }
  }

  close(): void {
    this.worker.terminate()
    this.closed.abort(new WorkerClosedError())
    this.eventChannel.port1.onmessage = null
    this.eventChannel.port1.close()
  }
}

export interface WorkerShutdownOptions {
  clearLocalData?: boolean
  accountId?: string
}

export interface WorkerLifecycleCallbacks {
  /** Creates the app's sync worker (whose entry file calls exposeSyncWorker) */
  createWorker: () => Worker
  telemetry?: SyncTelemetry
  onEvent: (event: ClientEvent) => void
  onReady?: () => void
  /**
   * The worker is closing. `internalRestart` means a new one is starting in its place, for another
   * account, or that another tab displaced it: either way what the app shows stays.
   */
  onShutdownCleanup?: (options: { internalRestart: boolean }) => void
  /** Another tab took over the account, and this tab's worker has closed (see "One active tab" in docs/sync-design.md) */
  onDisplaced?: () => void
  onStatusChange: (status: SyncStatus) => void
  onSyncWarning?: (message: string | null) => void
  onFatalError?: (message: string) => void
  /** The worker's script keeps failing to load while online (see `SyncStateSink.onWorkerLoadFailed`) */
  onWorkerLoadFailed?: () => void
  getAccountId?: () => string | null
}

/** A run starting a worker, which an `abortRun` effect aborts */
interface InitRun {
  id: number
  promise: Promise<void>
  abortController: AbortController
}

interface CloseOptions {
  accountId: string | null
  clearLocalData: boolean
  /** A new worker is starting in place of this one */
  internalRestart: boolean
  /** Runs once the worker has closed, before any local data is cleared */
  onClosed?: () => void
}

/**
 * Starts, restarts and shuts down the sync worker. Which of those it's doing is `state`, moved by
 * `transitionLifecycle` (workerLifecycleState.ts); this class holds the worker and carries out the
 * effects.
 */
export class WorkerLifecycleManager {
  private state: LifecycleState = INITIAL_LIFECYCLE_STATE
  /** The current worker, set as soon as it starts so whatever supersedes its run can shut it down */
  private session: WorkerSession | null = null
  private run: InitRun | null = null
  /** Retries a failed start, or restarts a worker that failed */
  private readonly timer = new RetryTimer()
  /** Settles once a worker is no longer on its way, for `ensureReady`. Set exactly while the phase is pending. */
  private settled: PromiseWithResolvers<void> | null = null
  /** Closing the worker. A run, or another shutdown, waits for it so local data is never cleared under a live worker. */
  private activeShutdown: Promise<void> | null = null
  private lastKnownAccountId: string | null = null
  private readonly pendingShutdownClearAccounts = new Set<string>()

  private readonly healthMonitor = new SyncWorkerHealthMonitor()

  constructor(private callbacks: WorkerLifecycleCallbacks) {}

  private get telemetry(): SyncTelemetry {
    return this.callbacks.telemetry ?? noopTelemetry
  }

  recordWorkerActivity(): void {
    this.healthMonitor.recordActivity()
  }

  /**
   * The current worker's API, even while it's starting: its calls then wait in the worker for `initRepo`
   * (see `SyncWorker.withContext`). `ensureReady` waits for the first items to load too.
   */
  getSyncApi(): SyncApi | null {
    return this.session?.api ?? null
  }

  isStarting(): boolean {
    return this.state.phase.kind === 'starting'
  }

  getCurrentAccountId(): string | null {
    return phaseAccountId(this.state.phase)
  }

  /** Whether another tab took over the account, so this tab's worker has closed until `initialize` takes over again */
  isDisplaced(): boolean {
    return this.state.phase.kind === 'displaced'
  }

  /** The worker's session stopped because another tab took over the account */
  markDisplaced(): void {
    this.dispatch({ type: 'displaced' })
  }

  /** The account a shutdown or local data clear applies to when none is given */
  private resolveTargetAccountId(accountId?: string): string | null {
    return accountId || this.getCurrentAccountId() || this.lastKnownAccountId || this.callbacks.getAccountId?.() || null
  }

  requestClearOnShutdown(accountId?: string): void {
    const target = this.resolveTargetAccountId(accountId)
    if (target) {
      this.pendingShutdownClearAccounts.add(target)
      this.lastKnownAccountId = target
    }
  }

  isClearingLocalData(accountId?: string): boolean {
    if (accountId) {
      return this.pendingShutdownClearAccounts.has(accountId)
    }
    return this.pendingShutdownClearAccounts.size > 0
  }

  /** The worker's API, waiting while one is starting, retrying or restarting */
  async ensureReady(): Promise<SyncApi> {
    while (this.settled) {
      await this.settled.promise
    }
    const api = this.getSyncApi()
    if (!api) {
      throw new Error('SyncBridge not initialized')
    }
    return api
  }

  /**
   * Makes this tab the account's active tab and starts a worker for it. A start that fails rejects,
   * and is retried in the background, unless another tab has the account by then. Joins a worker for the account that is already running or on
   * its way.
   */
  initialize(accountId: string): Promise<void> {
    this.lastKnownAccountId = accountId
    this.dispatch({ type: 'initialize', accountId })
    const { phase } = this.state
    if (phase.kind === 'starting' && this.run?.id === phase.run) {
      return this.run.promise
    }
    return this.settled?.promise ?? Promise.resolve()
  }

  async shutdown(options?: WorkerShutdownOptions): Promise<void> {
    const accountId = this.resolveTargetAccountId(options?.accountId)
    const clearLocalData = Boolean(options?.clearLocalData)
    if (clearLocalData && accountId) {
      this.pendingShutdownClearAccounts.add(accountId)
    }
    this.lastKnownAccountId = options?.accountId || this.getCurrentAccountId() || this.lastKnownAccountId

    this.dispatch({ type: 'shutdown' })
    await this.closeWorker({
      accountId,
      clearLocalData,
      internalRestart: false,
      onClosed: () => this.dispatch({ type: 'shutdownFinished' }),
    })
  }

  private dispatch(event: LifecycleEvent): void {
    const wasPending = isPending(this.state.phase)
    const { state, effects } = transitionLifecycle(this.state, event)
    this.state = state
    const pending = isPending(state.phase)
    if (!wasPending && pending) {
      this.settled = Promise.withResolvers<void>()
    } else if (wasPending && !pending) {
      this.settled?.resolve()
      this.settled = null
    }
    for (const effect of effects) {
      this.runEffect(effect)
    }
  }

  private runEffect(effect: LifecycleEffect): void {
    switch (effect.type) {
      case 'startRun':
        this.startRun(effect)
        break
      case 'abortRun':
        this.run?.abortController.abort(new AbortError('Initialization aborted'))
        this.run = null
        break
      case 'armTimer':
        this.timer.schedule(effect.delayMs, () => this.dispatch({ type: 'timerFired' }))
        break
      case 'cancelTimer':
        this.timer.cancel()
        break
      case 'ready':
        this.onRunReady()
        break
      case 'reportRetry':
        this.callbacks.onSyncWarning?.(`Sync initialization failed. Retrying in ${effect.delayMs / 1000}s...`)
        break
      case 'reportRestart':
        log.warn(`Restarting the sync worker after a ${effect.failure}`)
        this.callbacks.onStatusChange('connecting')
        this.callbacks.onSyncWarning?.('Sync connection lost. Reconnecting...')
        break
      case 'reportHalted': {
        const { message, status } = HALTED_REPORTS[effect.reason]
        log.error(`Sync halted: ${message}`)
        this.callbacks.onFatalError?.(message)
        this.callbacks.onStatusChange(status)
        break
      }
      case 'reportLoadFailed':
        this.callbacks.onWorkerLoadFailed?.()
        break
      case 'reportOffline':
        this.callbacks.onStatusChange('offline')
        break
      case 'closeDisplaced':
        fireAndForget(this.closeDisplaced(effect.accountId), 'WorkerLifecycleManager:closeDisplaced')
        break
    }
  }

  private startRun({ run: id, accountId, takeOver }: Extract<LifecycleEffect, { type: 'startRun' }>): void {
    const run: InitRun = { id, promise: Promise.resolve(), abortController: new AbortController() }
    this.run = run
    run.promise = this.runInitialization(id, accountId, takeOver, run.abortController.signal)
    // A retry or restart has no caller to see its failure, which was logged
    run.promise.catch(() => {})
  }

  /**
   * Starts a worker for run `id`. Once a newer run or a shutdown supersedes it, it returns quietly:
   * whatever superseded it takes over the worker and shuts it down cleanly.
   */
  private async runInitialization(
    id: number,
    accountId: string,
    takeOver: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const isCurrent = () => isCurrentRun(this.state, id)
    if (this.activeShutdown) {
      // The shutdown's own caller reports a failure to clear local data
      await this.activeShutdown.catch(() => {})
    }
    if (!isCurrent()) {
      return
    }

    try {
      if (this.session) {
        await this.closeWorker({ accountId, clearLocalData: false, internalRestart: true })
      }
    } catch (error) {
      if (!isCurrent()) return
      log.error('Failed to initialize SyncBridge:', error)
      this.dispatch({ type: 'runFailed', run: id, loadFailed: false })
      throw error
    }

    // Another tab starting at the same moment can take the lock between the takeover and this tab's
    // engine taking it. A takeover is retried once; after that, that tab keeps the account.
    for (let attempt = 0; ; attempt += 1) {
      if (!isCurrent()) {
        return
      }
      let session: WorkerSession | null = null
      try {
        this.callbacks.onStatusChange('connecting')
        await (takeOver ? takeOverActiveTab : waitForActiveTab)(accountId)
        throwIfSuperseded(isCurrent)

        session = this.startSession()
        await untilWorkerFails(
          session.worker,
          this.initSession(session, { accountId, signal, isCurrent }),
        )
        this.dispatch({ type: 'runSucceeded', run: id })
        return
      } catch (error) {
        if (!isCurrent()) {
          log.debug('Initialization aborted due to account change or concurrent shutdown')
          return
        }
        if (session) {
          session.close()
          if (this.session === session) {
            this.session = null
          }
        }
        if (isActiveTabTakenError(error)) {
          if (takeOver && attempt === 0) continue
          log.info('Another tab has the account')
          this.dispatch({ type: 'displaced' })
          return
        }
        log.error('Failed to initialize SyncBridge:', error)
        this.dispatch({
          type: 'runFailed',
          run: id,
          loadFailed: error instanceof WorkerLoadError && getOnlineState(),
        })
        throw error
      }
    }
  }

  /** Closes a displaced worker, keeping what the app shows, and tells the app */
  private async closeDisplaced(accountId: string): Promise<void> {
    try {
      await this.closeWorker({ accountId, clearLocalData: false, internalRestart: true })
    } finally {
      // An initialize while it closed has taken over again
      if (this.isDisplaced()) {
        this.callbacks.onDisplaced?.()
      }
    }
  }

  /** Starts a worker and makes it the current session, so a shutdown during initialization can shut it down */
  private startSession(): WorkerSession {
    const worker = this.callbacks.createWorker()
    worker.addEventListener('error', (event: ErrorEvent) => {
      const error = toWorkerError(event)
      log.error('Worker error:', error)
      this.telemetry.captureException(error, { origin: 'sync-worker-host' })
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new ErrorEvent('error', { error, message: event.message || error.message }))
      }
    })

    const session = new WorkerSession(worker, event => this.callbacks.onEvent(event))
    this.session = session
    return session
  }

  /** Opens the account's docs in a new session's worker and loads its items */
  private async initSession(
    session: WorkerSession,
    { accountId, signal, isCurrent }: {
      accountId: string
      signal: AbortSignal
      isCurrent: () => boolean
    },
  ): Promise<void> {
    const { api } = session
    // Once there's a worker to tell, so a key that arrives after this reaches it (`updateVaultKey`)
    const vaultKey = await exportKeyringData()
    throwIfSuperseded(isCurrent)
    await untilAborted(
      api.initRepo(accountId, vaultKey, {
        authToken: getVaultSession() || null,
      }),
      signal,
    )
    throwIfSuperseded(isCurrent)

    // The page's state from here on. The bridge passes on every later change.
    await untilAborted(Promise.all([
      api.setOnlineState(getOnlineState()),
      api.setVisibility(document.visibilityState !== 'hidden', false),
    ]), signal)
    throwIfSuperseded(isCurrent)

    await untilAborted(api.bootstrapItems(), signal)
    this.healthMonitor.recordActivity()
    throwIfSuperseded(isCurrent)
  }

  private onRunReady(): void {
    const { session } = this
    if (!session) return
    this.callbacks.onReady?.()
    this.callbacks.onSyncWarning?.(null)
    this.watchHealth(session)
  }

  /** Health-checks a ready session, closing it if it fails. The state decides what happens next. */
  private watchHealth(session: WorkerSession): void {
    this.healthMonitor.setupWorkerHealthCheck({
      worker: session.worker,
      ping: () => session.api.ping(),
      isCurrentWorker: () => this.session === session && this.state.phase.kind === 'ready',
      onSlowChange: slow => {
        this.callbacks.onSyncWarning?.(slow ? 'Sync connection is slow. Checking...' : null)
      },
      onPingAnswered: () => this.dispatch({ type: 'pingAnswered' }),
      onFailed: failure => {
        session.close()
        this.session = null
        this.dispatch({ type: 'failed', failure, at: Date.now() })
      },
    })
  }

  /**
   * Shuts the worker down, then clears the account's local data if asked (rule 5: the worker's docs
   * shut down before their storage is cleared). A close already in progress serves this one.
   */
  private async closeWorker(options: CloseOptions): Promise<void> {
    const { accountId, clearLocalData, internalRestart, onClosed } = options
    if (this.activeShutdown) {
      // The close in progress may be one that keeps what the app shows
      if (!internalRestart) {
        this.callbacks.onShutdownCleanup?.({ internalRestart })
      }
      await this.activeShutdown
      onClosed?.()
      if (accountId && (clearLocalData || this.pendingShutdownClearAccounts.has(accountId))) {
        await this.clearLocalData(accountId)
      }
      return
    }

    const shutdownPromise = this.performClose(options)
    this.activeShutdown = shutdownPromise
    try {
      await shutdownPromise
    } finally {
      if (this.activeShutdown === shutdownPromise) {
        this.activeShutdown = null
      }
    }
  }

  private async performClose({ accountId, clearLocalData, internalRestart, onClosed }: CloseOptions): Promise<void> {
    const shouldClearLocalData = clearLocalData || Boolean(accountId && this.pendingShutdownClearAccounts.has(accountId))

    this.healthMonitor.stopWorkerHeartbeat()

    const oldSession = this.session
    this.session = null

    this.callbacks.onShutdownCleanup?.({ internalRestart })

    if (oldSession) {
      try {
        await withTimeout(
          SYNC_TIMEOUTS.workerShutdown,
          signal => untilAborted(oldSession.api.shutdown({ clearLocalData: shouldClearLocalData }), signal),
          { reason: new Error('Sync worker shutdown timed out') },
        )
      } catch (err) {
        log.error('Failed to shut down worker cleanly:', err)
      }
      oldSession.close()
    }

    onClosed?.()

    if (shouldClearLocalData && accountId) {
      await this.clearLocalData(accountId)
    }
  }

  /** Clears the account's local data, throwing `LocalDataCleanupError` if any of it remains */
  private async clearLocalData(accountId: string): Promise<void> {
    try {
      await clearAccountLocalData(accountId)
    } finally {
      this.pendingShutdownClearAccounts.delete(accountId)
    }
  }
}

function toWorkerError(event: ErrorEvent): Error {
  if (event.error) return event.error
  // Only a script that couldn't be loaded fires a plain event. An uncaught error always has a message.
  return event.message ? new Error(event.message) : new WorkerLoadError()
}

/**
 * Settles with `started`, or rejects if the worker fails first. A worker whose script couldn't be
 * loaded only fires `error`, and never answers a call. Uncaught errors in a worker that did load don't
 * end up here: it reports them through its event port and cancels them (see `installWorkerListeners`).
 */
async function untilWorkerFails(worker: Worker, started: Promise<void>): Promise<void> {
  const failure = Promise.withResolvers<never>()
  const onError = (event: ErrorEvent) => failure.reject(toWorkerError(event))
  const onMessageError = () => failure.reject(new Error('Could not read a message from the sync worker'))
  worker.addEventListener('error', onError)
  worker.addEventListener('messageerror', onMessageError)
  try {
    await Promise.race([started, failure.promise])
  } finally {
    // Once the worker is ready, the health monitor handles its errors
    worker.removeEventListener('error', onError)
    worker.removeEventListener('messageerror', onMessageError)
  }
}

function throwIfSuperseded(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new AbortError('Initialization aborted')
}
