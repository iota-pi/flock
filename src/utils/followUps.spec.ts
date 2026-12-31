import type { ItemId } from '@vault/shared'
import type { Note, PersonItem } from '../shared/schemas/items'
import { getBlankPerson } from '../state/items'
import {
  formatFollowUpDate,
  fromFollowUpDate,
  getDaysLate,
  getFollowUps,
  setFollowUpDate,
  toFollowUpDate,
  toggleFollowUpDone,
  type FollowUpNote,
} from './followUps'

const NOW = new Date('2026-03-10T09:00:00')
const TODAY = new Date('2026-03-10T00:00:00')

function note(id: string, followUpDate?: string, overrides: Partial<Note> = {}): Note {
  return { id, text: id, archived: false, time: 1, ...(followUpDate && { followUpDate }), ...overrides }
}

function person(name: string, notes: Note[], overrides: Partial<PersonItem> = {}): PersonItem {
  return { ...getBlankPerson(name as ItemId, false), name, notes, ...overrides }
}

function getIds(items: PersonItem[]) {
  const { due, upcoming } = getFollowUps(items, TODAY)
  return { due: due.map(f => f.note.id), upcoming: upcoming.map(f => f.note.id) }
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('follow-up dates', () => {
  it('are local calendar days, whatever the time of day', () => {
    expect(toFollowUpDate(new Date(2026, 2, 10, 0, 0))).toBe('2026-03-10')
    expect(toFollowUpDate(new Date(2026, 2, 10, 23, 59))).toBe('2026-03-10')
    expect(fromFollowUpDate('2026-03-10').getTime()).toBe(new Date(2026, 2, 10).getTime())
  })

  it('are named relative to today', () => {
    expect(formatFollowUpDate('2026-03-10', TODAY)).toBe('Today')
    expect(formatFollowUpDate('2026-03-11', TODAY)).toBe('Tomorrow')
    expect(formatFollowUpDate('2026-03-09', TODAY)).toBe('Yesterday')
    expect(formatFollowUpDate('2026-03-13', TODAY))
      .toBe(new Date(2026, 2, 13).toLocaleDateString(undefined, { weekday: 'short' }))
    expect(formatFollowUpDate('2026-04-01', TODAY)).not.toContain('2026')
    expect(formatFollowUpDate('2027-04-01', TODAY)).toContain('2027')
  })

  it('are late only once the day has passed, and not once done', () => {
    expect(getDaysLate(note('a', '2026-03-10') as FollowUpNote, TODAY)).toBe(0)
    expect(getDaysLate(note('a', '2026-03-08') as FollowUpNote, TODAY)).toBe(2)
    expect(getDaysLate(note('a', '2026-03-08', { followUpDone: 1 }) as FollowUpNote, TODAY)).toBe(0)
  })
})

describe('getFollowUps', () => {
  it('splits due from upcoming, earliest first, and leaves out later ones', () => {
    expect(getIds([
      person('Bob', [note('today', '2026-03-10'), note('week', '2026-03-17'), note('later', '2026-03-18')]),
      person('Alice', [note('tomorrow', '2026-03-11'), note('late', '2026-02-01'), note('none')]),
    ])).toEqual({ due: ['late', 'today'], upcoming: ['tomorrow', 'week'] })
  })

  it('leaves out archived notes, and archived and deleted items', () => {
    expect(getIds([
      person('Alice', [note('a', '2026-03-10', { archived: true })]),
      person('Bob', [note('b', '2026-03-10')], { archived: true }),
      person('Carol', [note('c', '2026-03-10')], { deleted: true }),
    ])).toEqual({ due: [], upcoming: [] })
  })

  it('keeps one done today in its place until tomorrow', () => {
    expect(getIds([person('Alice', [
      note('today', '2026-03-08', { followUpDone: NOW.getTime() }),
      note('yesterday', '2026-03-08', { followUpDone: new Date('2026-03-09T23:59:00').getTime() }),
      note('open', '2026-03-10'),
    ])])).toEqual({ due: ['today', 'open'], upcoming: [] })
  })
})

describe('changing a follow-up', () => {
  it('reopens a done follow-up when its date changes', () => {
    const changed = setFollowUpDate(note('a', '2026-03-08', { followUpDone: 1 }), '2026-03-12')
    expect(changed).toStrictEqual(note('a', '2026-03-12'))
  })

  it('removes the keys rather than leaving them undefined', () => {
    expect(setFollowUpDate(note('a', '2026-03-08', { followUpDone: 1 }), undefined)).toStrictEqual(note('a'))
  })

  it('marks done and back again', () => {
    const open = note('a', '2026-03-08')
    const done = toggleFollowUpDone(open)
    expect(done.followUpDone).toBe(NOW.getTime())
    expect(toggleFollowUpDone(done)).toStrictEqual(open)
  })
})
