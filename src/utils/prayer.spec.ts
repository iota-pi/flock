import {
  buildPrayerFreqMap,
  getActiveItems,
  getLastPrayedFor,
  getPrayerHistory,
  getPrayerSchedule,
  getNaturalPrayerGoal,
  isPrayedForToday,
  isPrayerCompletedForToday,
  togglePrayedForToday,
} from './prayer'
import type { Item } from '../state/items'
import type { GroupItem } from 'src/shared/schemas/items'
import type { ItemId } from '@vault/shared'
import { addDays, subDays } from 'date-fns'

function makePerson(id: string, prayerFrequency: Item['prayerFrequency'], prayedFor: number[] = []): Item {
  return {
    id: id as ItemId,
    archived: false,
    created: Date.now(),
    description: '',
    name: id,
    prayedFor,
    prayerFrequency,
    notes: [],
    type: 'person',
  }
}

function makeTopic(id: string, prayerFrequency: Item['prayerFrequency'], prayedFor: number[] = []): Item {
  return {
    id: id as ItemId,
    archived: false,
    created: Date.now(),
    description: '',
    name: id,
    prayedFor,
    prayerFrequency,
    notes: [],
    type: 'topic',
  }
}

function makeGroup(
  id: string,
  members: string[],
  memberPrayerFrequency: GroupItem['memberPrayerFrequency'],
  memberPrayerTarget: GroupItem['memberPrayerTarget'] = 'all',
): GroupItem {
  return {
    id: id as ItemId,
    archived: false,
    created: Date.now(),
    description: '',
    name: id,
    prayedFor: [],
    prayerFrequency: 'none',
    notes: [],
    type: 'group',
    members: members.map(m => m as ItemId),
    memberPrayerFrequency,
    memberPrayerTarget,
  }
}

describe('prayer utilities', () => {
  it('builds effective frequency map including group member frequencies', () => {
    const p1 = makePerson('p1', 'none')
    const p2 = makePerson('p2', 'daily')
    const p3 = makePerson('p3', 'none')
    const g1 = makeGroup('g1', ['p1', 'p2', 'p3'], 'weekly', 'one')

    let items: Item[] = [p1, p2, p3, g1]
    let map = buildPrayerFreqMap(items)

    expect(map.get('p1' as ItemId)).toBeCloseTo(21)
    expect(map.get('p2' as ItemId)).toBeCloseTo(1)
    expect(map.get('p3' as ItemId)).toBeCloseTo(21)

    const g2 = makeGroup('g2', ['p1', 'p2', 'p3'], 'weekly', 'all')
    items = [...items, g2]
    map = buildPrayerFreqMap(items)

    expect(map.get('p1' as ItemId)).toBeCloseTo(7)
    expect(map.get('p2' as ItemId)).toBeCloseTo(1)
    expect(map.get('p3' as ItemId)).toBeCloseTo(7)
  })

  it('includes persons covered by groups in active items and schedules them correctly', () => {
    const now = Date.now()
    const oneDay = 24 * 60 * 60 * 1000

    // p1: covered by weekly group, last prayed 20 days ago
    const p1 = makePerson('p1', 'none', [now - (20 * oneDay)])
    // p2: daily, last prayed 1 day ago
    const p2 = makePerson('p2', 'daily', [now - (1 * oneDay)])
    const g1 = makeGroup('g1', ['p1'], 'weekly', 'all')

    const items: Item[] = [p1, p2, g1]

    const active = getActiveItems(items)
    // both persons should be active
    const ids = active.map(i => i.id)
    expect(ids).toContain('p1')
    expect(ids).toContain('p2')

    const schedule = getPrayerSchedule(items)
    // p1 (missed more) should come before p2
    expect(schedule[0]).toBe('p1')
    expect(schedule[1]).toBe('p2')
  })

  it('computes natural prayer goal from effective frequencies', () => {
    const now = Date.now()
    const oneDay = 24 * 60 * 60 * 1000

    const p1 = makePerson('p1', 'none', [now - (20 * oneDay)])
    const p2 = makePerson('p2', 'daily', [now - (1 * oneDay)])
    const g1 = makeGroup('g1', ['p1'], 'weekly', 'all')

    const items: Item[] = [p1, p2, g1]
    const goal = getNaturalPrayerGoal(items)

    // person contributions: 1/1 + 1/7 = ~1.1428 => ceil = 2
    expect(goal).toBe(2)
  })

  it('calculates correct goal for groups targeting "one" member', () => {
    // Group: Daily, 3 members, target "One"
    // Intent: Pray for 1 member of this group every day.
    // Goal contribution should be 1.
    const p1 = makePerson('p1', 'none')
    const p2 = makePerson('p2', 'none')
    const p3 = makePerson('p3', 'none')
    const g1 = makeGroup('g1', ['p1', 'p2', 'p3'], 'daily', 'one')

    const items: Item[] = [p1, p2, p3, g1]
    const goal = getNaturalPrayerGoal(items)

    expect(goal).toBe(1)
  })

  it('is one for a group targeting "one" member a day, whatever its size', () => {
    for (const size of [6, 20, 49, 100]) {
      const people = Array.from({ length: size }, (_, i) => makePerson(`p${i}`, 'none'))
      const group = makeGroup('g1', people.map(person => person.id), 'daily', 'one')
      expect(getNaturalPrayerGoal([...people, group])).toBe(1)
    }
  })

  it('calculates correct goal for groups targeting "all" members', () => {
    // Group: Daily, 3 members, target "All"
    // Intent: Pray for ALL members of this group every day.
    // Goal contribution should be 3.
    const p1 = makePerson('p1', 'none')
    const p2 = makePerson('p2', 'none')
    const p3 = makePerson('p3', 'none')
    const g1 = makeGroup('g1', ['p1', 'p2', 'p3'], 'daily', 'all')

    const items: Item[] = [p1, p2, p3, g1]
    const goal = getNaturalPrayerGoal(items)

    expect(goal).toBe(3)
  })

  it('should spread group members when multiple are overdue', () => {
    // Setup: Two groups, G1 and G2. 3 members each.
    // G1 members: A1, A2, A3
    // G2 members: B1, B2, B3
    // Both groups "daily". All members never prayed for (very overdue).

    const A1 = makePerson('A1', 'none')
    const A2 = makePerson('A2', 'none')
    const A3 = makePerson('A3', 'none')
    const G1 = makeGroup('G1', ['A1', 'A2', 'A3'], 'daily')

    const B1 = makePerson('B1', 'none')
    const B2 = makePerson('B2', 'none')
    const B3 = makePerson('B3', 'none')
    const G2 = makeGroup('G2', ['B1', 'B2', 'B3'], 'daily')

    // Scrambled input order
    const items = [A1, A2, B1, G1, B2, A3, G2, B3]

    const schedule = getPrayerSchedule(items)

    expect(schedule.length).toBe(6)

    // Check that we have exactly 2 As and 2 Bs in the first 4 items
    // This proves they are interleaved (or at least not clumped as AAA or BBB)
    expect(schedule.slice(0, 4).filter(id => id.startsWith('A')).length).toBe(2)
  })

  it('should shift by full frequency when target is "one"', () => {
    // Group G1: Weekly, 3 Members, Target One.
    // A1/A2 Last Prayed: 70 days ago (10 weeks).
    // A1 Next Due: 63 days ago (9 weeks).
    // A2 Effective Next: 56 days ago (8 weeks) [Shifted by 1 week].

    // Competing Item C1: Weekly.
    // We want C1 Next to be between 63 and 56 days ago (e.g. 60 days ago).
    // C1 Last Prayed: 67 days ago (60 + 7).

    // Result order should be: A1 (-63d), C1 (-60d), A2 (-56d).

    const now = Date.now()
    const oneDay = 24 * 60 * 60 * 1000
    // A interval is 14 days (Weekly * 2 members)
    // We want A Next = T - 63d. So Last = T - 63 - 14 = T - 77d.
    const aLast = now - 77 * oneDay
    const cLast = now - 67 * oneDay

    const A1 = makePerson('A1', 'none', [aLast])
    const A2 = makePerson('A2', 'none', [aLast])
    const G1 = makeGroup('G1', ['A1', 'A2'], 'weekly', 'one')

    const C1 = makePerson('C1', 'weekly', [cLast])

    const items = [A1, A2, C1, G1]
    const schedule = getPrayerSchedule(items)

    expect(schedule).toEqual(['A1', 'C1', 'A2'])
  })

  it('includes topic members in buildPrayerFreqMap and schedule', () => {
    const t1 = makeTopic('t1', 'none')
    const t2 = makeTopic('t2', 'daily')
    const g1 = makeGroup('g1', ['t1'], 'weekly', 'all')

    const items: Item[] = [t1, t2, g1]
    const map = buildPrayerFreqMap(items)

    expect(map.get('t1' as ItemId)).toBeCloseTo(7)
    expect(map.get('t2' as ItemId)).toBeCloseTo(1)

    const active = getActiveItems(items)
    const activeIds = active.map(i => i.id)
    expect(activeIds).toContain('t1')
    expect(activeIds).toContain('t2')
  })

  it('excludes archived group members when calculating effective group member target frequency', () => {
    const p1 = makePerson('p1', 'none')
    const p2 = makePerson('p2', 'none')
    p2.archived = true
    const g1 = makeGroup('g1', ['p1', 'p2'], 'weekly', 'one')

    // p2 is archived, so filterArchived will exclude p2
    const unarchivedItems = [p1, g1]
    const map = buildPrayerFreqMap(unarchivedItems)

    // Since only p1 is active, activeMemberCount is 1, so effective frequency is 7 days (weekly * 1)
    expect(map.get('p1' as ItemId)).toBeCloseTo(7)
  })

  it('spreads members of a newly added group across days relative to current time', () => {
    const now = Date.now()
    const oneDay = 24 * 60 * 60 * 1000

    // New group members with no prayer history (prayedFor: [])
    const p1 = makePerson('p1', 'none', [])
    const p2 = makePerson('p2', 'none', [])
    const p3 = makePerson('p3', 'none', [])
    const group = makeGroup('g1', ['p1', 'p2', 'p3'], 'daily', 'one')

    // Competing standalone item prayed for yesterday (due today: next = (now - 1d) + 1d = now)
    const c1 = makePerson('c1', 'daily', [now - oneDay])

    const items = [p1, p2, p3, group, c1]
    const schedule = getPrayerSchedule(items)

    // p1 effectiveNext = max(epoch+3d, now) + 0 = now (due today)
    // c1 effectiveNext = (now - 1d) + 1d = now (due today)
    // p2 effectiveNext = max(epoch+3d, now) + 1d = now + 1d (due tomorrow)
    // p3 effectiveNext = max(epoch+3d, now) + 2d = now + 2d (due day after tomorrow)
    expect(schedule.slice(0, 2)).toContain('p1')
    expect(schedule.slice(0, 2)).toContain('c1')
    expect(schedule[2]).toBe('p2')
    expect(schedule[3]).toBe('p3')
  })

  describe('getLastPrayedFor', () => {
    it('returns 0 when never prayed for', () => {
      expect(getLastPrayedFor({ prayedFor: [] })).toBe(0)
    })

    it('finds the latest time when the list is out of order', () => {
      expect(getLastPrayedFor({ prayedFor: [100, 300, 200] })).toBe(300)
    })

    it("leaves out today's prayers wherever they are in the list", () => {
      const now = Date.now()
      const yesterday = subDays(now, 1).getTime()
      const lastWeek = subDays(now, 7).getTime()

      expect(getLastPrayedFor({ prayedFor: [now, yesterday, lastWeek] }, true)).toBe(yesterday)
      expect(getLastPrayedFor({ prayedFor: [now] }, true)).toBe(0)
    })
  })

  describe('isPrayedForToday', () => {
    it("finds today's prayer when it isn't the last or latest in the list", () => {
      const now = new Date()
      const yesterday = subDays(now, 1).getTime()
      // A device with a wrong clock can record a future time
      const nextWeek = addDays(now, 7).getTime()

      expect(isPrayedForToday(makePerson('p1', 'daily', [nextWeek, now.getTime(), yesterday]))).toBe(true)
      expect(isPrayedForToday(makePerson('p1', 'daily', [nextWeek, yesterday]))).toBe(false)
    })
  })

  describe('getPrayerHistory', () => {
    it('is empty when never prayed for', () => {
      expect(getPrayerHistory([])).toEqual([])
    })

    it('groups days by month, latest month first, across years', () => {
      const prayedFor = [
        new Date(2025, 11, 31, 23, 59).getTime(),
        new Date(2026, 11, 3).getTime(),
        new Date(2026, 0, 1).getTime(),
        new Date(2026, 11, 10).getTime(),
      ]

      expect(getPrayerHistory(prayedFor)).toEqual([
        { month: new Date(2026, 11, 1), days: [3, 10] },
        { month: new Date(2026, 0, 1), days: [1] },
        { month: new Date(2025, 11, 1), days: [31] },
      ])
    })

    it('sorts times and counts each day once, without changing the list', () => {
      const prayedFor = [
        new Date(2026, 4, 9, 20).getTime(),
        new Date(2026, 4, 2, 8).getTime(),
        new Date(2026, 4, 9, 7).getTime(),
      ]
      const original = [...prayedFor]

      expect(getPrayerHistory(prayedFor)).toEqual([{ month: new Date(2026, 4, 1), days: [2, 9] }])
      expect(prayedFor).toEqual(original)
    })
  })

  describe('togglePrayedForToday', () => {
    it('adds a prayer for now when the item was not prayed for today', () => {
      const yesterday = subDays(new Date(), 1).getTime()
      const prayedFor = togglePrayedForToday(makePerson('p1', 'daily', [yesterday]))

      expect(prayedFor).toHaveLength(2)
      expect(prayedFor[0]).toBe(yesterday)
      expect(prayedFor[1]).toBeGreaterThan(yesterday)
    })

    it("removes today's prayers when the item was prayed for today", () => {
      const yesterday = subDays(new Date(), 1).getTime()
      const prayedFor = togglePrayedForToday(makePerson('p1', 'daily', [yesterday, Date.now()]))

      expect(prayedFor).toEqual([yesterday])
    })
  })

  describe('isPrayerCompletedForToday', () => {
    it('returns false for empty items array', () => {
      expect(isPrayerCompletedForToday([])).toBe(false)
    })

    it('returns false when items have no prayers recorded today', () => {
      const today = new Date()
      // A calendar day back, since a day is 25 hours long when daylight saving ends
      const yesterday = subDays(today, 1).getTime()
      const p1 = makePerson('p1', 'daily', [yesterday])
      const p2 = makePerson('p2', 'daily', [yesterday])
      expect(isPrayerCompletedForToday([p1, p2], undefined, today)).toBe(false)
    })

    it('returns false when only partially completed and goal is not met', () => {
      const today = new Date()
      const yesterday = subDays(today, 1).getTime()
      const p1 = makePerson('p1', 'daily', [today.getTime()])
      const p2 = makePerson('p2', 'daily', [yesterday])
      const p3 = makePerson('p3', 'daily', [yesterday])
      // 3 daily items -> naturalGoal = 3. Prayed for 1.
      expect(isPrayerCompletedForToday([p1, p2, p3], 3, today)).toBe(false)
    })

    it('returns true when all visible scheduled items have been prayed for today', () => {
      const today = new Date()
      const p1 = makePerson('p1', 'daily', [today.getTime()])
      const p2 = makePerson('p2', 'daily', [today.getTime()])
      // goal = 2, both prayed today
      expect(isPrayerCompletedForToday([p1, p2], 2, today)).toBe(true)
    })

    it('returns true when daily goal is reached even if not in original schedule order', () => {
      const today = new Date()
      const yesterday = subDays(today, 1).getTime()
      const p1 = makePerson('p1', 'daily', [yesterday])
      const p2 = makePerson('p2', 'daily', [today.getTime()])
      const p3 = makePerson('p3', 'daily', [today.getTime()])
      // goal = 2, completed = 2 (p2 and p3 prayed today)
      expect(isPrayerCompletedForToday([p1, p2, p3], 2, today)).toBe(true)
    })

    it('needs everyone due by a date to be prayed for, even once the goal is reached', () => {
      const today = new Date()
      const others = ['p1', 'p2'].map(id => makePerson(id, 'daily', [today.getTime()]))
      const due = makePerson('due', 'none')
      const dueIds = [due.id]
      expect(isPrayerCompletedForToday([...others, due], 2, today, dueIds)).toBe(false)
      const prayed = { ...due, prayedFor: [today.getTime()] }
      expect(isPrayerCompletedForToday([...others, prayed], 2, today, dueIds)).toBe(true)
    })

    it('returns false when items are deleted', () => {
      const today = new Date()
      const p1 = { ...makePerson('p1', 'daily', [today.getTime()]), deleted: true }
      expect(isPrayerCompletedForToday([p1], 1, today)).toBe(false)
    })
  })
})
