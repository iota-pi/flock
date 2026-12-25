import {
  INITIAL_SNAPSHOT_DUE_STATE,
  isSnapshotDue,
  snapshotDueAt,
  transitionSnapshotDue,
  type SnapshotDueEvent,
  type SnapshotDueState,
} from './snapshotDue'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

const DEBOUNCE = SYNC_TIMEOUTS.snapshotDebounce
const MAX_WAIT = SYNC_TIMEOUTS.snapshotMaxWait
const RESTORED = SYNC_TIMEOUTS.restoredSnapshotDelay
const UNTIL = 10_000

/** An event at a time, with how many items are queued once it has happened (1 unless given) */
type Step = [at: number, event: SnapshotDueEvent, dirtyCount?: number]

interface Row {
  name: string
  steps: Step[]
  /** How many items are queued when the result is read */
  dirtyCount?: number
  nextDueAt: number | undefined
  /** Whether a poll at each time uploads */
  dueAt?: Record<number, boolean>
  /** Until when outbound writes wait out a quota deferral (`OutboundQuota.deferredUntil`) */
  deferredUntil?: number
}

const marked = (delayMs?: number): SnapshotDueEvent => ({ type: 'marked', delayMs })
const requestNow: SnapshotDueEvent = { type: 'requestNow' }
const uploadStarted: SnapshotDueEvent = { type: 'uploadStarted' }
const uploadFailed: SnapshotDueEvent = { type: 'uploadFailed' }
const dequeued: SnapshotDueEvent = { type: 'dequeued' }

const failedUpload: Step[] = [[0, marked(0)], [0, uploadStarted], [0, uploadFailed]]

function steadyEdits(): Step[] {
  const steps: Step[] = []
  for (let at = 0; at < MAX_WAIT; at += DEBOUNCE / 2) {
    steps.push([at, marked()])
  }
  return steps
}

const rows: Row[] = [
  {
    name: 'an edit: due a debounce after it',
    steps: [[0, marked()]],
    nextDueAt: DEBOUNCE,
    dueAt: { [DEBOUNCE - 1]: false, [DEBOUNCE]: true },
  },
  {
    name: 'another edit before the debounce ends: puts it off',
    steps: [[0, marked()], [DEBOUNCE / 2, marked()]],
    nextDueAt: DEBOUNCE / 2 + DEBOUNCE,
  },
  {
    name: 'steady editing: due at the max wait after the first edit',
    steps: steadyEdits(),
    nextDueAt: MAX_WAIT,
  },
  {
    name: 'a request with its own delay: due after it',
    steps: [[0, marked(2000)]],
    nextDueAt: 2000,
    dueAt: { 1999: false, 2000: true },
  },
  {
    name: 'a request with its own delay, then an edit: the edit does not put it off',
    steps: [[0, marked(200)], [100, marked()]],
    nextDueAt: 200,
  },
  {
    name: 'restored at startup, then edits: still due after restoredSnapshotDelay',
    steps: [[0, marked(RESTORED)], [RESTORED / 2, marked()]],
    nextDueAt: RESTORED,
  },
  {
    name: 'nothing queued: never due',
    steps: [[0, marked(0)]],
    dirtyCount: 0,
    nextDueAt: undefined,
    dueAt: { 0: false },
  },
  {
    name: 'requested now: due at once',
    steps: [[0, marked()], [100, requestNow]],
    nextDueAt: 100,
    dueAt: { 100: true },
  },
  {
    name: 'requested now, then an edit: the edit does not put it off',
    steps: [[0, marked()], [100, requestNow], [200, marked()]],
    nextDueAt: 100,
  },
  {
    name: 'an edit, then two requests with their own delay: due when the first asked for',
    steps: [[0, marked()], [100, marked(RESTORED)], [200, marked(RESTORED)]],
    nextDueAt: 100 + RESTORED,
  },
  {
    name: 'an upload started: nothing stays due',
    steps: [[0, marked(0)], [0, uploadStarted]],
    nextDueAt: undefined,
    dueAt: { 0: false, [MAX_WAIT]: false },
  },
  {
    // A retry waits for the poll's own cadence or backoff, so a failing upload can't loop polls
    name: 'an upload failed: due at the next poll, without bringing one forward',
    steps: failedUpload,
    nextDueAt: undefined,
    dueAt: { 0: true },
  },
  {
    name: 'an upload failed, then an edit: brings a poll forward again',
    steps: [...failedUpload, [0, marked()]],
    nextDueAt: DEBOUNCE,
  },
  {
    name: 'an upload failed, then the next upload started: stops retrying',
    steps: [...failedUpload, [0, uploadStarted]],
    nextDueAt: undefined,
    dueAt: { 0: false },
  },
  {
    // One deferral for every outbound write (OutboundQuota): a refused upload or a refused push
    name: 'outbound writes deferred after an upload failed: not due before the deferral ends, then at the next poll',
    steps: failedUpload,
    deferredUntil: UNTIL,
    nextDueAt: undefined,
    dueAt: { [UNTIL - 1]: false, [UNTIL]: true },
  },
  {
    name: 'outbound writes deferred (a push refused for the log quota), then an edit: due no sooner than the deferral ends',
    steps: [[0, marked(0)]],
    deferredUntil: UNTIL,
    nextDueAt: UNTIL,
    dueAt: { 5000: false, [UNTIL]: true },
  },
  {
    // C5: otherwise every manifest sync of an account at its quota sends a batch to be refused
    name: 'outbound writes deferred, then a manifest sync makes the items due: not due before the deferral ends',
    steps: [...failedUpload, [0, requestNow]],
    deferredUntil: UNTIL,
    nextDueAt: UNTIL,
    dueAt: { 0: false, [UNTIL]: true },
  },
  {
    name: 'the deferral lifted by a flush (the page closing or the user asking): due at once',
    steps: [...failedUpload, [0, requestNow]],
    nextDueAt: 0,
    dueAt: { 0: true },
  },
  {
    name: 'the deferral lifted by a new rewrite: retries at the next poll',
    steps: failedUpload,
    nextDueAt: undefined,
    dueAt: { 0: true },
  },
  {
    name: 'an item dequeued with others left: still due',
    steps: [[0, marked()], [0, marked()], [0, dequeued]],
    nextDueAt: DEBOUNCE,
  },
  {
    name: 'the last item dequeued, then an edit: starts a fresh max wait',
    steps: [[0, marked()], [0, dequeued, 0], [MAX_WAIT - 1000, marked()]],
    nextDueAt: MAX_WAIT - 1000 + DEBOUNCE,
  },
]

function run(steps: Step[]): SnapshotDueState {
  return steps.reduce(
    (state, [at, event, dirtyCount = 1]) => transitionSnapshotDue(state, event, { now: at, dirtyCount }),
    INITIAL_SNAPSHOT_DUE_STATE,
  )
}

describe('transitionSnapshotDue', () => {
  it.each(rows)('$name', ({ steps, dirtyCount = 1, nextDueAt, dueAt = {}, deferredUntil = 0 }) => {
    const state = run(steps)

    expect(snapshotDueAt(state, { now: 0, dirtyCount, notBefore: deferredUntil })).toBe(nextDueAt)
    for (const [at, expected] of Object.entries(dueAt)) {
      const notBefore = Number(at) < deferredUntil ? deferredUntil : 0
      expect(isSnapshotDue(state, { now: Number(at), dirtyCount, notBefore }), `due at ${at}`).toBe(expected)
    }
  })

  it('returns the same state when nothing changes', () => {
    const state = run([[0, marked()]])
    expect(transitionSnapshotDue(state, dequeued, { now: 0, dirtyCount: 1 })).toBe(state)
    const requested = run([[0, marked()], [100, requestNow]])
    expect(transitionSnapshotDue(requested, requestNow, { now: 100, dirtyCount: 1 })).toBe(requested)
  })
})
