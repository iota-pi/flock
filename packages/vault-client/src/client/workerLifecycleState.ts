import { SYNC_TIMEOUTS } from '../shared/syncConfig'

/**
 * Where the main thread's sync worker stands, as one state value and a pure transition function.
 * `WorkerLifecycleManager` owns the worker, the run that starts it, the timer and the shutdown
 * sequence, and carries out the effects each transition returns.
 */

/** How a ready worker failed: it crashed, or it stopped answering pings */
export type WorkerFailure = 'crash' | 'timeout'

/** What kept happening until sync gave up. It only picks what the user is told. */
export type HaltReason = 'start' | WorkerFailure

export type LifecyclePhase =
  /** No account is syncing: nothing has started, or a shutdown finished */
  | { kind: 'idle' }
  /** Run `run` is starting a worker for the account */
  | { kind: 'starting'; accountId: string; run: number }
  /** A start failed, and the timer starts the next attempt */
  | { kind: 'retryWaiting'; accountId: string }
  | { kind: 'ready'; accountId: string }
  /** The worker crashed or hung, and the timer starts a new one */
  | { kind: 'restarting'; accountId: string }
  /** Sync gave up on the worker, for `reason`. Only an `initialize` starts sync again. */
  | { kind: 'halted'; accountId: string; reason: HaltReason }
  /** A shutdown is closing the worker. An `initialize` may take over, and waits for it to finish. */
  | { kind: 'shuttingDown' }
  /**
   * Another tab took over the account, so this tab's worker has closed, leaving what the app shows in
   * place. Only an `initialize` (taking over again) starts sync again.
   */
  | { kind: 'displaced'; accountId: string }

export interface LifecycleState {
  phase: LifecyclePhase
  /** Failed starts in a row, which picks the retry delay. Only a success or a new `initialize` resets it. */
  initFailures: number
  /** Starts in a row that failed because the worker's script couldn't be loaded, reset as `initFailures` is */
  loadFailures: number
  /** Failures of ready workers, of either kind, each within `CRASH_RESET_WINDOW_MS` of the one before */
  crashes: number
  /**
   * Workers that hung since one last answered a ping. A time window can't reset this, since each hang
   * takes over a minute to confirm. Nor can other activity, since every start has some.
   */
  timeouts: number
  /** When a ready worker last failed (epoch ms) */
  lastFailureAt: number
  /** The latest run's number, so a run can tell that a newer one or a shutdown superseded it */
  lastRun: number
}

export type LifecycleEvent =
  | { type: 'initialize'; accountId: string }
  | { type: 'runSucceeded'; run: number }
  /**
   * `loadFailed` means the worker's script couldn't be loaded though the device was online. Offline,
   * a failed load says nothing about whether the script still exists.
   */
  | { type: 'runFailed'; run: number; loadFailed: boolean }
  /** The retry or restart timer fired */
  | { type: 'timerFired' }
  /** The ready worker failed at `at` (epoch ms), and has been closed */
  | { type: 'failed'; failure: WorkerFailure; at: number }
  /** The ready worker answered a ping */
  | { type: 'pingAnswered' }
  | { type: 'shutdown' }
  /** A shutdown closed the worker, before it clears any local data */
  | { type: 'shutdownFinished' }
  /** Another tab took over the account: the ready worker's session stopped, or a run couldn't take the lock */
  | { type: 'displaced' }

export type LifecycleEffect =
  /**
   * `takeOver` takes the account from another tab, which only an `initialize` may do. A retry or restart
   * gives way instead: the user may have moved to that tab since.
   */
  | { type: 'startRun'; run: number; accountId: string; takeOver: boolean }
  /** Abort the run in flight, which a newer run or a shutdown superseded */
  | { type: 'abortRun' }
  | { type: 'armTimer'; delayMs: number }
  | { type: 'cancelTimer' }
  /** The run's worker is ready: report it and watch its health */
  | { type: 'ready' }
  | { type: 'reportRetry'; delayMs: number }
  | { type: 'reportRestart'; failure: WorkerFailure }
  /** Sync gave up, so it stays stopped until something initializes again */
  | { type: 'reportHalted'; reason: HaltReason }
  /** The worker's script keeps failing to load, so retrying may never help and the app should recover */
  | { type: 'reportLoadFailed' }
  | { type: 'reportOffline' }
  /** Close the worker without resetting what the app shows, then tell the app it was displaced */
  | { type: 'closeDisplaced'; accountId: string }

export interface LifecycleTransition {
  state: LifecycleState
  effects: LifecycleEffect[]
}

/** Failed starts retried before giving up, each after the next of `INIT_RETRY_DELAYS` */
export const MAX_INIT_RETRIES = 5
export const INIT_RETRY_DELAYS: readonly number[] = [2000, 5000, 10000, 30000, 60000]
/** Failed loads in a row before the app is told. One can be a passing network fault, which the first retry gets past. */
const LOAD_FAILURES_BEFORE_REPORT = 2

/** Crashes in a row, and hangs in a row, at which sync gives up rather than restart the worker */
export const MAX_CONSECUTIVE_CRASHES = 3
export const MAX_CONSECUTIVE_TIMEOUTS = 5
/** This long without a failure starts the count of crashes again */
export const CRASH_RESET_WINDOW_MS = 60000

const NO_START_FAILURES = { initFailures: 0, loadFailures: 0 }
const NO_FAILURES = { ...NO_START_FAILURES, crashes: 0, timeouts: 0, lastFailureAt: 0 }

export const INITIAL_LIFECYCLE_STATE: LifecycleState = {
  phase: { kind: 'idle' },
  ...NO_FAILURES,
  lastRun: 0,
}

/** The account the phase is syncing, or about to */
export function phaseAccountId(phase: LifecyclePhase): string | null {
  return 'accountId' in phase ? phase.accountId : null
}

/** Whether a worker is on its way, so `ensureReady` waits rather than failing */
export function isPending(phase: LifecyclePhase): boolean {
  return phase.kind === 'starting' || phase.kind === 'retryWaiting' || phase.kind === 'restarting'
}

/** Whether `run` is still the run starting the worker */
export function isCurrentRun(state: LifecycleState, run: number): boolean {
  return state.phase.kind === 'starting' && state.phase.run === run
}

export function initRetryDelay(initFailures: number): number {
  return INIT_RETRY_DELAYS[Math.min(initFailures, INIT_RETRY_DELAYS.length - 1)]
}

function unchanged(state: LifecycleState): LifecycleTransition {
  return { state, effects: [] }
}

/** Stops what the phase has in flight: its run or its timer */
function leave(phase: LifecyclePhase): LifecycleEffect[] {
  switch (phase.kind) {
    case 'starting':
      return [{ type: 'abortRun' }]
    case 'retryWaiting':
    case 'restarting':
      return [{ type: 'cancelTimer' }]
    default:
      return []
  }
}

function startRun(
  state: LifecycleState,
  accountId: string,
  { takeOver, effects = [] }: { takeOver: boolean; effects?: LifecycleEffect[] },
): LifecycleTransition {
  const run = state.lastRun + 1
  return {
    state: { ...state, phase: { kind: 'starting', accountId, run }, lastRun: run },
    effects: [...effects, { type: 'startRun', run, accountId, takeOver }],
  }
}

function halt(state: LifecycleState, accountId: string, reason: HaltReason): LifecycleTransition {
  return {
    state: { ...state, phase: { kind: 'halted', accountId, reason } },
    effects: [{ type: 'reportHalted', reason }],
  }
}

/** Whether the phase is running, or bringing up, a worker for the account */
function isActiveFor(phase: LifecyclePhase, accountId: string): boolean {
  return (isPending(phase) || phase.kind === 'ready') && phaseAccountId(phase) === accountId
}

/** The next state, and what the manager must do. Returns `state` itself when nothing changes. */
export function transitionLifecycle(state: LifecycleState, event: LifecycleEvent): LifecycleTransition {
  const { phase } = state
  switch (event.type) {
    case 'initialize':
      // A worker for the account that is running or on its way serves this
      if (isActiveFor(phase, event.accountId)) return unchanged(state)
      return startRun({ ...state, ...NO_FAILURES }, event.accountId, { takeOver: true, effects: leave(phase) })

    case 'runSucceeded':
      if (!isCurrentRun(state, event.run) || phase.kind !== 'starting') return unchanged(state)
      return {
        state: { ...state, phase: { kind: 'ready', accountId: phase.accountId }, ...NO_START_FAILURES },
        effects: [{ type: 'ready' }],
      }

    case 'runFailed': {
      if (!isCurrentRun(state, event.run) || phase.kind !== 'starting') return unchanged(state)
      const loadFailures = event.loadFailed ? state.loadFailures + 1 : 0
      const loadReport: LifecycleEffect[] = loadFailures >= LOAD_FAILURES_BEFORE_REPORT
        ? [{ type: 'reportLoadFailed' }]
        : []
      if (state.initFailures >= MAX_INIT_RETRIES) {
        const halted = halt(state, phase.accountId, 'start')
        return { ...halted, effects: [...halted.effects, ...loadReport] }
      }
      const delayMs = initRetryDelay(state.initFailures)
      return {
        state: {
          ...state,
          phase: { kind: 'retryWaiting', accountId: phase.accountId },
          initFailures: state.initFailures + 1,
          loadFailures,
        },
        effects: [{ type: 'armTimer', delayMs }, { type: 'reportRetry', delayMs }, ...loadReport],
      }
    }

    case 'timerFired':
      if (phase.kind !== 'retryWaiting' && phase.kind !== 'restarting') return unchanged(state)
      return startRun(state, phase.accountId, { takeOver: false })

    case 'failed': {
      if (phase.kind !== 'ready') return unchanged(state)
      const { failure, at } = event
      const crashes = at - state.lastFailureAt > CRASH_RESET_WINDOW_MS ? 1 : state.crashes + 1
      const timeouts = failure === 'timeout' ? state.timeouts + 1 : state.timeouts
      const counted = { ...state, crashes, timeouts, lastFailureAt: at }
      const gaveUp = failure === 'timeout' ? timeouts >= MAX_CONSECUTIVE_TIMEOUTS : crashes >= MAX_CONSECUTIVE_CRASHES
      if (gaveUp) return halt(counted, phase.accountId, failure)
      return {
        state: { ...counted, phase: { kind: 'restarting', accountId: phase.accountId } },
        effects: [
          { type: 'armTimer', delayMs: SYNC_TIMEOUTS.workerRestartDelay },
          { type: 'reportRestart', failure },
        ],
      }
    }

    case 'pingAnswered':
      if (state.timeouts === 0) return unchanged(state)
      return { state: { ...state, timeouts: 0 }, effects: [] }

    case 'shutdown':
      if (phase.kind === 'shuttingDown') return unchanged(state)
      return { state: { ...state, phase: { kind: 'shuttingDown' }, ...NO_FAILURES }, effects: leave(phase) }

    case 'shutdownFinished':
      // An initialize during the shutdown took over, and reports its own status
      if (phase.kind !== 'shuttingDown') return unchanged(state)
      return { state: { ...state, phase: { kind: 'idle' } }, effects: [{ type: 'reportOffline' }] }

    case 'displaced':
      if (phase.kind !== 'ready' && phase.kind !== 'starting') return unchanged(state)
      return {
        state: { ...state, phase: { kind: 'displaced', accountId: phase.accountId }, ...NO_FAILURES },
        effects: [...leave(phase), { type: 'closeDisplaced', accountId: phase.accountId }],
      }
  }
}
