import { addDays, differenceInCalendarDays, getDaysInMonth } from 'date-fns'
import { ITEM_LIMITS } from '../shared/constants/limits'
import type { Occasion } from '../shared/schemas/items'
import { compareItems, isItem, type Item } from '../state/items'
import { formatFollowUpDate, toFollowUpDate } from './followUps'

/** How many days ahead an occasion shows as coming up, which leaves time to send a card */
const UPCOMING_DAYS = 14
/** How many days an occasion stays after it has passed, so that one isn't missed by a day */
const PAST_DAYS = 2
/** A leap year, so that 29 February is valid when the year isn't known */
const ANY_YEAR = 2000

export const OCCASION_KINDS = ['birthday', 'anniversary', 'remembrance', 'other'] as const

const KIND_NAMES = new Map<string, string>([
  ['birthday', 'Birthday'],
  ['anniversary', 'Anniversary'],
  ['remembrance', 'Remembrance'],
  ['other', 'Other'],
])

/** The name of a kind, with kinds from a later version of the app shown as "Other" */
export function getKindName(kind: string): string {
  return KIND_NAMES.get(kind) ?? 'Other'
}

/** A calendar day, whose year may not be known. `month` counts from 1. */
type OccasionDate = { year?: number, month: number, day: number }

/** Reads YYYY-MM-DD or --MM-DD, or returns undefined if it isn't a real day */
export function parseOccasionDate(date: string): OccasionDate | undefined {
  const match = /^(?:([12]\d{3})|-)-(\d{2})-(\d{2})$/.exec(date)
  if (!match) return undefined
  const year = match[1] ? Number(match[1]) : undefined
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return undefined
  if (day > getDaysInMonth(new Date(year ?? ANY_YEAR, month - 1))) return undefined
  return { year, month, day }
}

/** Writes a day as YYYY-MM-DD or --MM-DD, or returns undefined if it isn't a real one */
export function toOccasionDate({ year, month, day }: OccasionDate): string | undefined {
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = `${year ?? '-'}-${pad(month)}-${pad(day)}`
  return parseOccasionDate(date) && date
}

export function formatOccasionDate(date: string): string {
  const parsed = parseOccasionDate(date)
  if (!parsed) return 'Unknown date'
  return new Date(parsed.year ?? ANY_YEAR, parsed.month - 1, parsed.day).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    year: parsed.year === undefined ? undefined : 'numeric',
  })
}

export function getOccasionName({ kind, label }: Pick<Occasion, 'kind' | 'label'>): string {
  const name = label?.trim()
  if (name) return name
  return KIND_NAMES.has(kind) && kind !== 'other' ? getKindName(kind) : 'Significant date'
}

/** In calendar order, whatever the year */
export function compareOccasions(a: Occasion, b: Occasion): number {
  return a.date.slice(-5).localeCompare(b.date.slice(-5))
    || getOccasionName(a).localeCompare(getOccasionName(b))
}

export function hasBirthday(item: Item): boolean {
  return item.occasions?.some(({ kind }) => kind === 'birthday') ?? false
}

/** Checks a label's length as the user types it */
export function isLabelTooLong(label: string): boolean {
  return label.trim().length > ITEM_LIMITS.OCCASION_LABEL_MAX
}

/** The first time an occasion falls on or after `from`, or undefined if it doesn't again */
export function getNextDate(occasion: Occasion, from: Date): Date | undefined {
  const parsed = parseOccasionDate(occasion.date)
  if (!parsed) return undefined
  const { year, month, day } = parsed

  // 29 February falls on the 28th in other years
  const inYear = (y: number) => new Date(y, month - 1, Math.min(day, getDaysInMonth(new Date(y, month - 1))))
  if (occasion.repeats === 'once') {
    const date = year === undefined ? undefined : inYear(year)
    return date && date >= from ? date : undefined
  }
  const firstYear = Math.max(from.getFullYear(), year ?? 0)
  const date = inYear(firstYear)
  return date >= from ? date : inYear(firstYear + 1)
}

export type Occurrence = {
  item: Item
  occasion: Occasion
  /** The start of the day it falls on, in local time */
  date: Date
}

/**
 * Occasions that are today or have just passed, latest first, and those coming up, earliest first
 */
export function getOccurrences(items: Item[], today: Date): { current: Occurrence[], upcoming: Occurrence[] } {
  const firstDate = addDays(today, -PAST_DAYS)
  const lastDate = addDays(today, UPCOMING_DAYS)

  const occurrences = items
    .filter(item => isItem(item) && !item.archived && !item.deleted)
    .flatMap(item => (item.occasions ?? []).flatMap(occasion => {
      const date = getNextDate(occasion, firstDate)
      return date && date <= lastDate ? [{ item, occasion, date }] : []
    }))

  const compareNames = (a: Occurrence, b: Occurrence) => compareItems(a.item, b.item)
  return {
    current: occurrences
      .filter(({ date }) => date <= today)
      .sort((a, b) => b.date.getTime() - a.date.getTime() || compareNames(a, b)),
    upcoming: occurrences
      .filter(({ date }) => date > today)
      .sort((a, b) => a.date.getTime() - b.date.getTime() || compareNames(a, b)),
  }
}

/** What an occurrence is, such as "Birthday · turns 40" or "Wedding anniversary · 10 years" */
export function describeOccasion({ occasion, date }: Occurrence, today: Date): string {
  const name = getOccasionName(occasion)
  const year = parseOccasionDate(occasion.date)?.year
  const years = year === undefined ? 0 : date.getFullYear() - year
  if (years <= 0) return name
  if (occasion.kind === 'birthday') {
    return `${name} · ${date < today ? 'turned' : 'turns'} ${years}`
  }
  return `${name} · ${years} ${years === 1 ? 'year' : 'years'}`
}

/** When an occurrence is, such as "Today", "2 days ago" or "5 Jan" */
export function formatOccurrence({ date }: Occurrence, today: Date): string {
  const daysAgo = differenceInCalendarDays(today, date)
  return daysAgo > 1 ? `${daysAgo} days ago` : formatFollowUpDate(toFollowUpDate(date), today)
}
