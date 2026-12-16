import type { ItemId } from '@vault/shared'
import { addToIndex, removeFromIndex, type NormalizedIndexDocument } from './AutomergeIndexManager'

const ids = (value: string) => value.split(' ').filter(Boolean) as ItemId[]

/** An index frozen throughout, so a change that edits it in place throws */
function makeIndex(live: string, tombstones: string): NormalizedIndexDocument {
  return Object.freeze({
    accountId: 'account',
    itemIds: Object.freeze(ids(live)) as ItemId[],
    tombstoneIds: Object.freeze(ids(tombstones)) as ItemId[],
    metadata: Object.freeze({ prayerGoal: 5 }),
    lastManifestSyncTime: 1234,
  })
}

interface Case {
  name: string
  live: string
  tombstones: string
  change: string
  /** The live and tombstoned IDs expected, or null if the same index should come back */
  expected: [live: string, tombstones: string] | null
}

const addCases: Case[] = [
  { name: 'adds a new item after the others', live: 'a', tombstones: '', change: 'b', expected: ['a b', ''] },
  { name: 'adds only the items it lacks', live: 'a b', tombstones: '', change: 'b c', expected: ['a b c', ''] },
  { name: 'adds a repeated ID once', live: '', tombstones: '', change: 'a a', expected: ['a', ''] },
  { name: 'changes nothing for live items', live: 'a b', tombstones: 'x', change: 'b a', expected: null },
  { name: 'changes nothing for no items', live: 'a', tombstones: 'x', change: '', expected: null },
  { name: 'keeps the tombstones of other items', live: 'a', tombstones: 'x y', change: 'b', expected: ['a b', 'x y'] },
  { name: 'clears only the tombstone of an item it adds', live: 'a', tombstones: 'x y', change: 'x', expected: ['a x', 'y'] },
  { name: 'clears the tombstone of a live item', live: 'a b', tombstones: 'a x', change: 'a', expected: ['a b', 'x'] },
]

const removeCases: Case[] = [
  { name: 'tombstones a live item', live: 'a b', tombstones: '', change: 'a', expected: ['b', 'a'] },
  { name: 'tombstones an item it never had', live: 'a', tombstones: '', change: 'x', expected: ['a', 'x'] },
  { name: 'tombstones a repeated ID once', live: 'a', tombstones: '', change: 'a a', expected: ['', 'a'] },
  { name: 'changes nothing for tombstoned items', live: 'a', tombstones: 'x y', change: 'y x', expected: null },
  { name: 'changes nothing for no items', live: 'a', tombstones: 'x', change: '', expected: null },
  { name: 'keeps existing tombstones', live: 'a b', tombstones: 'x y', change: 'a x', expected: ['b', 'x y a'] },
  { name: 'removes a live item that is tombstoned already', live: 'a b', tombstones: 'a x', change: 'a', expected: ['b', 'a x'] },
]

describe.each([
  { name: 'addToIndex', change: addToIndex, cases: addCases },
  { name: 'removeFromIndex', change: removeFromIndex, cases: removeCases },
])('$name', ({ change, cases }) => {
  it.each(cases)('$name', ({ live, tombstones, change: changedIds, expected }) => {
    const index = makeIndex(live, tombstones)
    const result = change(index, ids(changedIds))

    const [expectedLive, expectedTombstones] = expected ?? [live, tombstones]
    expect(result).toEqual({ ...index, itemIds: ids(expectedLive), tombstoneIds: ids(expectedTombstones) })
    expect(result === index).toBe(expected === null)
    // The manager tells listeners about the item IDs only when the array changes
    expect(result.itemIds === index.itemIds).toBe(expectedLive === live)
    // What's written must need no further change, or every later call would write again
    expect(change(result, ids(changedIds))).toBe(result)
  })
})
