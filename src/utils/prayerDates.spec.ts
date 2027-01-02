import type { ItemId } from '@vault/shared'
import type { Note, Occasion } from '../shared/schemas/items'
import { getBlankGroup, getBlankPerson, type Item } from '../state/items'
import { getDueForPrayer } from './prayerDates'

const TODAY = new Date('2026-03-10T00:00:00')
const at = (time: string) => new Date(time).getTime()

function person(id: string, overrides: Partial<Item> = {}): Item {
  return { ...getBlankPerson(id as ItemId, false), name: id, ...overrides } as Item
}

function birthday(date: string): Occasion {
  return { id: `b-${date}`, kind: 'birthday', date, repeats: 'yearly' }
}

function followUp(followUpDate: string, overrides: Partial<Note> = {}): Note {
  return { id: `f-${followUpDate}`, text: 'Exam\nmore', archived: false, time: 1, followUpDate, ...overrides }
}

const getDue = (items: Item[], today = TODAY) => [...getDueForPrayer(items, today)]

describe('getDueForPrayer', () => {
  it('has occasions from today and the two days before, then follow-ups, with reasons', () => {
    expect(getDue([
      person('late', { notes: [followUp('2026-02-01')] }),
      person('tomorrow', { occasions: [birthday('--03-11')], notes: [followUp('2026-03-11')] }),
      person('twoDaysAgo', { occasions: [birthday('--03-08')] }),
      person('threeDaysAgo', { occasions: [birthday('--03-07')] }),
      person('today', { occasions: [birthday('1986-03-10')] }),
      person('untitled', { notes: [followUp('2026-03-10', { text: '' })] }),
    ])).toEqual([
      ['today', 'Birthday · turns 40 · today'],
      ['twoDaysAgo', 'Birthday · 2 days ago'],
      ['late', 'Follow up: Exam'],
      ['untitled', 'Follow up'],
    ])
  })

  it('gives the occasion as the reason when there is a follow-up too', () => {
    expect(getDue([person('ann', { occasions: [birthday('--03-10')], notes: [followUp('2026-03-10')] })]))
      .toEqual([['ann', 'Birthday · today']])
  })

  it('asks once for each date', () => {
    const occasions = [birthday('--03-09')]
    const notes = [followUp('2026-03-05')]
    expect(getDue([
      person('before', { occasions, prayedFor: [at('2026-03-08T23:59:00')] }),
      person('since', { occasions, prayedFor: [at('2026-03-09T00:00:00')] }),
      person('followedSince', { notes, prayedFor: [at('2026-03-06T09:00:00')] }),
      // Prayed for since the birthday, but not since the follow-up
      person('newDate', {
        occasions, notes: [followUp('2026-03-10')], prayedFor: [at('2026-03-09T09:00:00')],
      }),
    ]).map(([id]) => id)).toEqual(['before', 'newDate'])
  })

  it('stays due on the day after being prayed for or followed up', () => {
    const now = at('2026-03-10T09:00:00')
    expect(getDue([
      person('prayed', { occasions: [birthday('--03-10')], prayedFor: [now] }),
      person('done', { notes: [followUp('2026-03-10', { followUpDone: now })] }),
      person('doneBefore', { notes: [followUp('2026-03-10', { followUpDone: at('2026-03-09T09:00:00') })] }),
    ]).map(([id]) => id)).toEqual(['prayed', 'done'])
  })

  it('leaves out groups and archived items', () => {
    const occasions = [birthday('--03-10')]
    expect(getDue([
      { ...getBlankGroup('group' as ItemId, false), name: 'group', occasions },
      person('archived', { occasions, archived: true }),
    ])).toEqual([])
  })

  it('has a 29 February birthday on the 28th in other years', () => {
    const items = [person('leap', { occasions: [birthday('--02-29')] })]
    expect(getDue(items, new Date('2026-02-28T00:00:00'))).toEqual([['leap', 'Birthday · today']])
    expect(getDue(items, new Date('2028-02-28T00:00:00'))).toEqual([])
  })
})
