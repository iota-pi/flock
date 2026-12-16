import {
  INITIAL_LOG_PULL_STATE,
  isBehindLog,
  transitionLogPull,
  type LogPullEvent,
  type LogPullState,
} from './logPullState'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

const NOW = 1_000_000

const idle: LogPullState = { hasMorePages: false, catchingUp: false }
const morePages: LogPullState = { hasMorePages: true, catchingUp: false }
const catchingUp: LogPullState = { hasMorePages: false, catchingUp: true }
const catchingUpWithMore: LogPullState = { hasMorePages: true, catchingUp: true }

const rows: { name: string; from: LogPullState; event: LogPullEvent; to: LogPullState }[] = [
  // Pages
  { name: 'records more pages', from: idle, event: { type: 'pageRead', end: 'morePages' }, to: morePages },
  {
    name: 'stays catching up while there are more pages',
    from: catchingUp,
    event: { type: 'pageRead', end: 'morePages' },
    to: catchingUpWithMore,
  },
  {
    name: 'finishes catching up at the end of the log',
    from: catchingUpWithMore,
    event: { type: 'pageRead', end: 'logEnd' },
    to: idle,
  },
  {
    name: 'never polls again at once after a truncated page (rule 4)',
    from: morePages,
    event: { type: 'pageRead', end: 'truncated' },
    to: idle,
  },
  {
    name: 'stays catching up after a truncated page',
    from: catchingUpWithMore,
    event: { type: 'pageRead', end: 'truncated' },
    to: catchingUp,
  },

  // Catching up: the manifest syncs themselves are asks on ManifestSyncManager
  { name: 'reads a dropped page again at once', from: idle, event: { type: 'pageDropped' }, to: morePages },
  {
    name: 'reads the log once catch-up\'s manifest sync has run',
    from: morePages,
    event: { type: 'catchUpSynced' },
    to: catchingUpWithMore,
  },

  { name: 'starts over once rewound', from: catchingUpWithMore, event: { type: 'rewound' }, to: idle },
  { name: 'forgets where reading stopped on stop', from: catchingUpWithMore, event: { type: 'stop' }, to: catchingUp },
]

describe('transitionLogPull', () => {
  it.each(rows.map(row => [row.name, row] as const))('%s', (_name, row) => {
    expect(transitionLogPull(row.from, row.event)).toEqual(row.to)
  })
})

describe('isBehindLog', () => {
  const recent = NOW - 1000

  it('is behind with no finished pull, or one older than the catch-up age', () => {
    expect(isBehindLog(INITIAL_LOG_PULL_STATE, null, NOW)).toBe(true)
    expect(isBehindLog(INITIAL_LOG_PULL_STATE, recent, NOW)).toBe(false)
    expect(isBehindLog(INITIAL_LOG_PULL_STATE, recent, recent + SYNC_TIMEOUTS.logCatchUpAge + 1)).toBe(true)
  })

  it('is not behind while catching up', () => {
    expect(isBehindLog(catchingUp, null, NOW)).toBe(false)
  })
})
