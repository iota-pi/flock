import type { PendingMark } from './stores/itemSyncRecords'
import { areStuckItemsEqual, countStuckItems } from './stuckItems'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

const NOW = 10 * SYNC_TIMEOUTS.stuckPendingAge
const OLD = NOW - SYNC_TIMEOUTS.stuckPendingAge
const RECENT = OLD + 1

function mark(createdAt: number, blocked?: PendingMark['blocked']): PendingMark {
  return { tick: 1, createdAt, ...(blocked ? { blocked } : {}) }
}

describe('countStuckItems', () => {
  it('counts only marks that have waited the full age', () => {
    expect(countStuckItems([mark(OLD), mark(RECENT)], NOW)).toEqual({ unknown: 1 })
  })

  it('reports none when nothing has waited that long', () => {
    expect(countStuckItems([mark(RECENT), mark(RECENT)], NOW)).toBeUndefined()
  })

  // Builds before 2026-12-22 also recorded `snapshotOnly`
  it('counts each by what the push recorded, taking a reason it doesn\'t know as unknown', () => {
    const counts = countStuckItems(
      [mark(OLD, 'unloadable'), mark(OLD), mark(OLD, 'snapshotOnly' as PendingMark['blocked']), mark(OLD, 'unloadable')],
      NOW,
    )

    expect(counts).toEqual({ unknown: 2, unloadable: 2 })
  })
})

describe('areStuckItemsEqual', () => {
  it('compares counts by reason, treating none as absent', () => {
    expect(areStuckItemsEqual(undefined, undefined)).toBe(true)
    expect(areStuckItemsEqual({ unknown: 1 }, { unknown: 1 })).toBe(true)
    expect(areStuckItemsEqual({ unknown: 1 }, { unknown: 2 })).toBe(false)
    expect(areStuckItemsEqual({ unknown: 1 }, undefined)).toBe(false)
    expect(areStuckItemsEqual({ unknown: 1 }, { unknown: 1, unloadable: 1 })).toBe(false)
  })
})
