import type { ItemId } from '@vault/shared'
import type { Occasion, PersonItem } from '../shared/schemas/items'
import { getBlankPerson } from '../state/items'
import {
  compareOccasions,
  describeOccasion,
  formatOccasionDate,
  formatOccurrence,
  getNextDate,
  getOccasionName,
  getOccurrences,
  parseOccasionDate,
  toOccasionDate,
} from './occasions'

const TODAY = new Date(2026, 2, 10)

function occasion(date: string, overrides: Partial<Occasion> = {}): Occasion {
  return { id: date, kind: 'birthday', date, repeats: 'yearly', ...overrides }
}

function person(name: string, occasions: Occasion[] | undefined, overrides: Partial<PersonItem> = {}): PersonItem {
  return { ...getBlankPerson(name as ItemId, false), name, occasions, ...overrides }
}

function getDates(items: PersonItem[], today = TODAY) {
  const { current, upcoming } = getOccurrences(items, today)
  return { current: current.map(o => o.occasion.date), upcoming: upcoming.map(o => o.occasion.date) }
}

describe('occasion dates', () => {
  it('may lack a year', () => {
    expect(parseOccasionDate('1990-03-14')).toEqual({ year: 1990, month: 3, day: 14 })
    expect(parseOccasionDate('--03-14')).toEqual({ year: undefined, month: 3, day: 14 })
    expect(toOccasionDate({ year: 1990, month: 3, day: 4 })).toBe('1990-03-04')
    expect(toOccasionDate({ month: 2, day: 29 })).toBe('--02-29')
  })

  it.each(['', '1990', '1990-02-29', '--02-30', '--13-01', '--00-10', '--01-00', '0990-01-01', '03-14'])(
    'refuses %j', date => {
      expect(parseOccasionDate(date)).toBeUndefined()
      expect(formatOccasionDate(date)).toBe('Unknown date')
      expect(getNextDate(occasion(date), TODAY)).toBeUndefined()
    },
  )

  it('refuses days that are not numbers', () => {
    expect(toOccasionDate({ month: 3, day: NaN })).toBeUndefined()
    expect(toOccasionDate({ year: NaN, month: 3, day: 1 })).toBeUndefined()
  })

  it('show the year only when it is known', () => {
    expect(formatOccasionDate('1990-03-14')).toContain('1990')
    expect(formatOccasionDate('--03-14')).not.toContain('2000')
  })

  it('sort by day of the year', () => {
    const dates = [occasion('1990-12-01'), occasion('--03-14'), occasion('2001-01-20')]
    expect(dates.sort(compareOccasions).map(o => o.date)).toEqual(['2001-01-20', '--03-14', '1990-12-01'])
  })
})

describe('getNextDate', () => {
  it.each([
    ['today', '1990-03-10', new Date(2026, 2, 10)],
    ['later this year', '--12-25', new Date(2026, 11, 25)],
    ['next year once it has passed', '--03-09', new Date(2027, 2, 9)],
    ['not before the year it starts', '2028-06-01', new Date(2028, 5, 1)],
  ])('repeats yearly: %s', (_name, date, expected) => {
    expect(getNextDate(occasion(date), TODAY)).toEqual(expected)
  })

  it('moves 29 February to the 28th in other years', () => {
    expect(getNextDate(occasion('2000-02-29'), new Date(2027, 0, 1))).toEqual(new Date(2027, 1, 28))
    expect(getNextDate(occasion('2000-02-29'), new Date(2028, 0, 1))).toEqual(new Date(2028, 1, 29))
    expect(getNextDate(occasion('--02-29'), new Date(2027, 2, 1))).toEqual(new Date(2028, 1, 29))
  })

  it('falls only in its own year when it does not repeat', () => {
    expect(getNextDate(occasion('2026-03-12', { repeats: 'once' }), TODAY)).toEqual(new Date(2026, 2, 12))
    expect(getNextDate(occasion('2025-03-12', { repeats: 'once' }), TODAY)).toBeUndefined()
    expect(getNextDate(occasion('--03-12', { repeats: 'once' }), TODAY)).toBeUndefined()
  })
})

describe('getOccurrences', () => {
  it('splits today and the two days before, latest first, from the next two weeks', () => {
    const dates = ['--03-07', '--03-08', '--03-09', '--03-10', '--03-11', '--03-24', '--03-25']
    expect(getDates([person('Alice', dates.map(date => occasion(date)))])).toEqual({
      current: ['--03-10', '--03-09', '--03-08'],
      upcoming: ['--03-11', '--03-24'],
    })
  })

  it('looks over the end of the year both ways', () => {
    const alice = person('Alice', [occasion('--12-31'), occasion('--01-03')])
    expect(getDates([alice], new Date(2026, 11, 30))).toEqual({ current: [], upcoming: ['--12-31', '--01-03'] })
    expect(getDates([alice], new Date(2027, 0, 1))).toEqual({ current: ['--12-31'], upcoming: ['--01-03'] })
  })

  it('leaves out archived and deleted items, and those without occasions', () => {
    const occasions = [occasion('--03-10')]
    expect(getDates([
      person('Alice', occasions, { archived: true }),
      person('Bob', occasions, { deleted: true }),
      person('Carol', undefined),
    ])).toEqual({ current: [], upcoming: [] })
  })
})

describe('describing occasions', () => {
  function describeOn(date: Date, value: Occasion) {
    return describeOccasion({ item: person('Alice', []), occasion: value, date }, TODAY)
  }

  it('counts the years when they are known', () => {
    expect(describeOn(TODAY, occasion('1986-03-10'))).toBe('Birthday · turns 40')
    expect(describeOn(new Date(2026, 2, 9), occasion('1986-03-09'))).toBe('Birthday · turned 40')
    expect(describeOn(TODAY, occasion('--03-10'))).toBe('Birthday')
    expect(describeOn(TODAY, occasion('2026-03-10'))).toBe('Birthday')
    expect(describeOn(TODAY, occasion('2025-03-10', { kind: 'remembrance', label: 'Mum’s death' })))
      .toBe('Mum’s death · 1 year')
    expect(describeOn(TODAY, occasion('2016-03-10', { kind: 'anniversary' }))).toBe('Anniversary · 10 years')
  })

  it('names kinds it does not know by their label', () => {
    expect(getOccasionName({ kind: 'graduation' })).toBe('Significant date')
    expect(getOccasionName({ kind: 'graduation', label: 'Graduation' })).toBe('Graduation')
  })

  it('says how long ago one was, rather than a weekday that could be yet to come', () => {
    const on = (date: Date) => formatOccurrence({ item: person('A', []), occasion: occasion('--03-08'), date }, TODAY)
    expect(on(new Date(2026, 2, 8))).toBe('2 days ago')
    expect(on(new Date(2026, 2, 9))).toBe('Yesterday')
    expect(on(TODAY)).toBe('Today')
  })
})
