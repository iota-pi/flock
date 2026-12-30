import {
  CRASH_RESET_WINDOW_MS,
  INITIAL_LIFECYCLE_STATE,
  INIT_RETRY_DELAYS,
  MAX_CONSECUTIVE_CRASHES,
  MAX_CONSECUTIVE_TIMEOUTS,
  MAX_INIT_RETRIES,
  initRetryDelay,
  isPending,
  phaseAccountId,
  transitionLifecycle,
  type HaltReason,
  type LifecycleEffect,
  type LifecycleEvent,
  type LifecyclePhase,
  type LifecycleState,
  type WorkerFailure,
} from './workerLifecycleState'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

const LAST_RUN = 4
/** When the test's failures happen */
const NOW = 1_000_000

function state(phase: LifecyclePhase, overrides: Partial<LifecycleState> = {}): LifecycleState {
  return { ...INITIAL_LIFECYCLE_STATE, phase, lastRun: LAST_RUN, ...overrides }
}

const idle: LifecyclePhase = { kind: 'idle' }
const shuttingDown: LifecyclePhase = { kind: 'shuttingDown' }
const starting = (accountId = 'a', run = LAST_RUN): LifecyclePhase => ({ kind: 'starting', accountId, run })
const retryWaiting = (accountId = 'a'): LifecyclePhase => ({ kind: 'retryWaiting', accountId })
const ready = (accountId = 'a'): LifecyclePhase => ({ kind: 'ready', accountId })
const restarting = (accountId = 'a'): LifecyclePhase => ({ kind: 'restarting', accountId })
const halted = (reason: HaltReason = 'crash'): LifecyclePhase => ({ kind: 'halted', accountId: 'a', reason })
const displaced = (accountId = 'a'): LifecyclePhase => ({ kind: 'displaced', accountId })

const init = (accountId = 'a'): LifecycleEvent => ({ type: 'initialize', accountId })
const runFailed = ({ run = LAST_RUN, loadFailed = false } = {}): LifecycleEvent => ({ type: 'runFailed', run, loadFailed })
const NEXT_RUN = LAST_RUN + 1
const startRun = (accountId = 'a', takeOver = true): LifecycleEffect => (
  { type: 'startRun', run: NEXT_RUN, accountId, takeOver }
)
const ABORT_RUN: LifecycleEffect = { type: 'abortRun' }
const CANCEL_TIMER: LifecycleEffect = { type: 'cancelTimer' }

interface Row {
  name: string
  from: LifecycleState
  event: LifecycleEvent
  phase: LifecyclePhase
  initFailures?: number
  loadFailures?: number
  crashes?: number
  timeouts?: number
  effects?: LifecycleEffect[]
}

/** Each row runs one transition and checks the phase, failure counts and effects */
function runTable(rows: Row[]): void {
  it.each(rows.map(row => [row.name, row] as const))('%s', (_name, row) => {
    const { state: next, effects } = transitionLifecycle(row.from, row.event)
    expect(next.phase).toEqual(row.phase)
    expect(next.initFailures).toBe(row.initFailures ?? row.from.initFailures)
    expect(next.loadFailures).toBe(row.loadFailures ?? row.from.loadFailures)
    expect(next.crashes).toBe(row.crashes ?? row.from.crashes)
    expect(next.timeouts).toBe(row.timeouts ?? row.from.timeouts)
    expect(effects).toEqual(row.effects ?? [])
    // Only starting a run takes a new run number
    const startsRun = effects.some(effect => effect.type === 'startRun')
    expect(next.lastRun).toBe(startsRun ? NEXT_RUN : row.from.lastRun)
  })
}

describe('transitionLifecycle', () => {
  describe('initialize', () => {
    runTable([
      {
        name: 'starts a run from idle',
        from: state(idle),
        event: init(),
        phase: starting('a', NEXT_RUN),
        effects: [startRun()],
      },
      {
        name: 'joins a ready worker for the same account',
        from: state(ready()),
        event: init(),
        phase: ready(),
      },
      {
        name: 'joins a run for the same account',
        from: state(starting()),
        event: init(),
        phase: starting(),
      },
      {
        name: 'joins a retry for the same account, keeping its failure count',
        from: state(retryWaiting(), { initFailures: 2 }),
        event: init(),
        phase: retryWaiting(),
      },
      {
        name: 'joins a restart for the same account',
        from: state(restarting()),
        event: init(),
        phase: restarting(),
      },
      {
        name: 'starts again after repeated crashes, resetting the counts',
        from: state(halted('crash'), { crashes: 3, timeouts: 1, lastFailureAt: NOW }),
        event: init(),
        phase: starting('a', NEXT_RUN),
        crashes: 0,
        timeouts: 0,
        effects: [startRun()],
      },
      {
        name: 'starts again after repeated hangs, resetting the counts',
        from: state(halted('timeout'), { crashes: 1, timeouts: 5, lastFailureAt: NOW }),
        event: init(),
        phase: starting('a', NEXT_RUN),
        crashes: 0,
        timeouts: 0,
        effects: [startRun()],
      },
      {
        name: 'starts again after giving up on failed starts, resetting the counts',
        from: state(halted('start'), { initFailures: MAX_INIT_RETRIES, loadFailures: 2 }),
        event: init(),
        phase: starting('a', NEXT_RUN),
        initFailures: 0,
        loadFailures: 0,
        effects: [startRun()],
      },
      {
        name: 'starts another account from halted',
        from: state(halted('start')),
        event: init('b'),
        phase: starting('b', NEXT_RUN),
        effects: [startRun('b')],
      },
      {
        name: 'aborts a run for another account',
        from: state(starting('a')),
        event: init('b'),
        phase: starting('b', NEXT_RUN),
        effects: [ABORT_RUN, startRun('b')],
      },
      {
        name: 'cancels a pending retry for another account and resets the failure count',
        from: state(retryWaiting('a'), { initFailures: 3 }),
        event: init('b'),
        phase: starting('b', NEXT_RUN),
        initFailures: 0,
        effects: [CANCEL_TIMER, startRun('b')],
      },
      {
        name: 'cancels a pending restart for another account',
        from: state(restarting('a')),
        event: init('b'),
        phase: starting('b', NEXT_RUN),
        effects: [CANCEL_TIMER, startRun('b')],
      },
      {
        name: 'takes over from a shutdown, whose close the run waits for',
        from: state(shuttingDown),
        event: init(),
        phase: starting('a', NEXT_RUN),
        effects: [startRun()],
      },
    ])
  })

  describe('a run finishing', () => {
    runTable([
      {
        name: 'a success makes the worker ready and resets the failure count',
        from: state(starting(), { initFailures: 3 }),
        event: { type: 'runSucceeded', run: LAST_RUN },
        phase: ready(),
        initFailures: 0,
        effects: [{ type: 'ready' }],
      },
      {
        name: 'a superseded run succeeding changes nothing',
        from: state(starting()),
        event: { type: 'runSucceeded', run: LAST_RUN - 1 },
        phase: starting(),
      },
      {
        name: 'a run succeeding after a shutdown changes nothing',
        from: state(shuttingDown),
        event: { type: 'runSucceeded', run: LAST_RUN },
        phase: shuttingDown,
      },
      {
        name: 'the first failure retries after the first delay',
        from: state(starting()),
        event: runFailed(),
        phase: retryWaiting(),
        initFailures: 1,
        effects: [{ type: 'armTimer', delayMs: INIT_RETRY_DELAYS[0] }, { type: 'reportRetry', delayMs: INIT_RETRY_DELAYS[0] }],
      },
      {
        name: 'later failures back off further',
        from: state(starting(), { initFailures: 2 }),
        event: runFailed(),
        phase: retryWaiting(),
        initFailures: 3,
        effects: [{ type: 'armTimer', delayMs: INIT_RETRY_DELAYS[2] }, { type: 'reportRetry', delayMs: INIT_RETRY_DELAYS[2] }],
      },
      {
        name: 'halts once the retries run out',
        from: state(starting(), { initFailures: MAX_INIT_RETRIES }),
        event: runFailed(),
        phase: halted('start'),
        effects: [{ type: 'reportHalted', reason: 'start' }],
      },
      {
        name: 'a superseded run failing changes nothing',
        from: state(starting('b')),
        event: runFailed({ run: LAST_RUN - 1 }),
        phase: starting('b'),
      },
    ])
  })

  describe('a script that fails to load', () => {
    const LOAD_REPORT: LifecycleEffect = { type: 'reportLoadFailed' }
    const retry = (delayMs: number): LifecycleEffect[] => [{ type: 'armTimer', delayMs }, { type: 'reportRetry', delayMs }]

    runTable([
      {
        name: 'the first failure is only retried',
        from: state(starting()),
        event: runFailed({ loadFailed: true }),
        phase: retryWaiting(),
        initFailures: 1,
        loadFailures: 1,
        effects: retry(INIT_RETRY_DELAYS[0]),
      },
      {
        name: 'the second in a row is reported, and still retried',
        from: state(starting(), { initFailures: 1, loadFailures: 1 }),
        event: runFailed({ loadFailed: true }),
        phase: retryWaiting(),
        initFailures: 2,
        loadFailures: 2,
        effects: [...retry(INIT_RETRY_DELAYS[1]), LOAD_REPORT],
      },
      {
        name: 'another kind of failure starts the count again',
        from: state(starting(), { initFailures: 1, loadFailures: 1 }),
        event: runFailed(),
        phase: retryWaiting(),
        initFailures: 2,
        loadFailures: 0,
        effects: retry(INIT_RETRY_DELAYS[1]),
      },
      {
        name: 'the last failure is reported as well as fatal',
        from: state(starting(), { initFailures: MAX_INIT_RETRIES, loadFailures: 1 }),
        event: runFailed({ loadFailed: true }),
        phase: halted('start'),
        effects: [{ type: 'reportHalted', reason: 'start' }, LOAD_REPORT],
      },
      {
        name: 'a retry keeps the count',
        from: state(retryWaiting(), { initFailures: 1, loadFailures: 1 }),
        event: { type: 'timerFired' },
        phase: starting('a', NEXT_RUN),
        effects: [startRun('a', false)],
      },
      {
        name: 'a success resets the count',
        from: state(starting(), { initFailures: 2, loadFailures: 2 }),
        event: { type: 'runSucceeded', run: LAST_RUN },
        phase: ready(),
        initFailures: 0,
        loadFailures: 0,
        effects: [{ type: 'ready' }],
      },
    ])
  })

  describe('the timer', () => {
    runTable([
      {
        name: 'a retry starts a new run for the same account, keeping the failure count',
        from: state(retryWaiting(), { initFailures: 2 }),
        event: { type: 'timerFired' },
        phase: starting('a', NEXT_RUN),
        effects: [startRun('a', false)],
      },
      {
        name: 'a restart starts a new run for the crashed account',
        from: state(restarting()),
        event: { type: 'timerFired' },
        phase: starting('a', NEXT_RUN),
        effects: [startRun('a', false)],
      },
      {
        name: 'a stale timer changes nothing',
        from: state(ready()),
        event: { type: 'timerFired' },
        phase: ready(),
      },
      {
        name: 'a timer firing after a shutdown changes nothing',
        from: state(shuttingDown),
        event: { type: 'timerFired' },
        phase: shuttingDown,
      },
    ])
  })

  describe('a ready worker failing', () => {
    const failed = (failure: WorkerFailure): LifecycleEvent => ({ type: 'failed', failure, at: NOW })
    const restart = (failure: WorkerFailure): LifecycleEffect[] => [
      { type: 'armTimer', delayMs: SYNC_TIMEOUTS.workerRestartDelay },
      { type: 'reportRestart', failure },
    ]

    runTable([
      {
        name: 'a crash restarts it after a delay',
        from: state(ready()),
        event: failed('crash'),
        phase: restarting(),
        crashes: 1,
        effects: restart('crash'),
      },
      {
        name: 'a hang restarts it after a delay, and counts as a crash too',
        from: state(ready()),
        event: failed('timeout'),
        phase: restarting(),
        crashes: 1,
        timeouts: 1,
        effects: restart('timeout'),
      },
      {
        name: 'too many crashes halt it, keeping its account',
        from: state(ready(), { crashes: MAX_CONSECUTIVE_CRASHES - 1, lastFailureAt: NOW - CRASH_RESET_WINDOW_MS }),
        event: failed('crash'),
        phase: halted('crash'),
        crashes: MAX_CONSECUTIVE_CRASHES,
        effects: [{ type: 'reportHalted', reason: 'crash' }],
      },
      {
        name: 'a crash long after the last starts the count of crashes again',
        from: state(ready(), { crashes: MAX_CONSECUTIVE_CRASHES - 1, lastFailureAt: NOW - CRASH_RESET_WINDOW_MS - 1 }),
        event: failed('crash'),
        phase: restarting(),
        crashes: 1,
        effects: restart('crash'),
      },
      {
        name: 'as many hangs as the limit on crashes only restart it',
        from: state(ready(), { crashes: MAX_CONSECUTIVE_CRASHES - 1, timeouts: MAX_CONSECUTIVE_CRASHES - 1, lastFailureAt: NOW }),
        event: failed('timeout'),
        phase: restarting(),
        crashes: MAX_CONSECUTIVE_CRASHES,
        timeouts: MAX_CONSECUTIVE_CRASHES,
        effects: restart('timeout'),
      },
      {
        name: 'too many hangs halt it, however long they took',
        from: state(ready(), { crashes: 1, timeouts: MAX_CONSECUTIVE_TIMEOUTS - 1, lastFailureAt: NOW - 90000 }),
        event: failed('timeout'),
        phase: halted('timeout'),
        crashes: 1,
        timeouts: MAX_CONSECUTIVE_TIMEOUTS,
        effects: [{ type: 'reportHalted', reason: 'timeout' }],
      },
      {
        name: 'an answered ping starts the count of hangs again, but not of crashes',
        from: state(ready(), { crashes: 2, timeouts: 4, lastFailureAt: NOW }),
        event: { type: 'pingAnswered' },
        phase: ready(),
        timeouts: 0,
      },
      {
        name: 'the restarted worker becoming ready keeps both counts',
        from: state(starting(), { crashes: 2, timeouts: 4, lastFailureAt: NOW }),
        event: { type: 'runSucceeded', run: LAST_RUN },
        phase: ready(),
        effects: [{ type: 'ready' }],
      },
      {
        name: 'a shutdown resets both counts',
        from: state(ready(), { crashes: 2, timeouts: 4, lastFailureAt: NOW }),
        event: { type: 'shutdown' },
        phase: shuttingDown,
        crashes: 0,
        timeouts: 0,
      },
      {
        name: 'a failure reported outside ready changes nothing',
        from: state(starting()),
        event: failed('crash'),
        phase: starting(),
      },
    ])
  })

  describe('shutdown', () => {
    runTable([
      {
        name: 'from idle, still reports offline once closed',
        from: state(idle),
        event: { type: 'shutdown' },
        phase: shuttingDown,
      },
      {
        name: 'aborts a run',
        from: state(starting()),
        event: { type: 'shutdown' },
        phase: shuttingDown,
        effects: [ABORT_RUN],
      },
      {
        name: 'cancels a retry and resets the failure count',
        from: state(retryWaiting(), { initFailures: 3 }),
        event: { type: 'shutdown' },
        phase: shuttingDown,
        initFailures: 0,
        effects: [CANCEL_TIMER],
      },
      {
        name: 'during a restart never leaves a restart pending',
        from: state(restarting()),
        event: { type: 'shutdown' },
        phase: shuttingDown,
        effects: [CANCEL_TIMER],
      },
      {
        name: 'from ready drops the account',
        from: state(ready()),
        event: { type: 'shutdown' },
        phase: shuttingDown,
      },
      {
        name: 'during another shutdown changes nothing',
        from: state(shuttingDown),
        event: { type: 'shutdown' },
        phase: shuttingDown,
      },
      {
        name: 'finishing reports offline',
        from: state(shuttingDown),
        event: { type: 'shutdownFinished' },
        phase: idle,
        effects: [{ type: 'reportOffline' }],
      },
      {
        name: 'finishing after an initialize took over changes nothing',
        from: state(starting()),
        event: { type: 'shutdownFinished' },
        phase: starting(),
      },
    ])
  })

  describe('another tab taking over', () => {
    runTable([
      {
        name: 'closes a ready worker without a reset',
        from: state(ready()),
        event: { type: 'displaced' },
        phase: displaced(),
        effects: [{ type: 'closeDisplaced', accountId: 'a' }],
      },
      {
        name: 'aborts a run that could not take the lock, and resets the failure count',
        from: state(starting(), { initFailures: 2 }),
        event: { type: 'displaced' },
        phase: displaced(),
        initFailures: 0,
        effects: [ABORT_RUN, { type: 'closeDisplaced', accountId: 'a' }],
      },
      {
        name: 'is ignored once shutting down',
        from: state(shuttingDown),
        event: { type: 'displaced' },
        phase: shuttingDown,
      },
      {
        name: 'is ignored while waiting to retry',
        from: state(retryWaiting()),
        event: { type: 'displaced' },
        phase: retryWaiting(),
      },
      {
        name: 'initialize takes the account back',
        from: state(displaced()),
        event: init(),
        phase: starting('a', NEXT_RUN),
        effects: [startRun()],
      },
    ])
  })

  it('returns the same state when nothing changes', () => {
    const from = state(ready())
    expect(transitionLifecycle(from, { type: 'timerFired' }).state).toBe(from)
  })
})

describe('lifecycle helpers', () => {
  it('only treats a worker on its way as pending', () => {
    expect([idle, starting(), retryWaiting(), ready(), restarting(), halted(), shuttingDown, displaced()].map(isPending))
      .toEqual([false, true, true, false, true, false, false, false])
  })

  it('has an account in every phase but idle and shuttingDown', () => {
    expect([idle, starting(), retryWaiting(), ready(), restarting(), halted(), shuttingDown, displaced()].map(phaseAccountId))
      .toEqual([null, 'a', 'a', 'a', 'a', 'a', null, 'a'])
  })

  it('clamps the retry delay at the last one', () => {
    expect(initRetryDelay(0)).toBe(INIT_RETRY_DELAYS[0])
    expect(initRetryDelay(100)).toBe(INIT_RETRY_DELAYS.at(-1))
  })
})
