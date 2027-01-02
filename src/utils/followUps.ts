import { addDays, differenceInCalendarDays, format, parseISO } from 'date-fns'
import { compareItems, isItem, type Item } from '../state/items'
import type { Note } from '../shared/schemas/items'
import { isSameDay } from './index'

/** How many days ahead a follow-up shows as coming up */
const UPCOMING_DAYS = 7

export type FollowUpNote = Note & { followUpDate: string }

export type FollowUp = {
  item: Item
  note: FollowUpNote
}

/** `date`'s local calendar day as YYYY-MM-DD, which doesn't move with the time zone as a timestamp would */
export function toFollowUpDate(date: Date): string {
  return format(date, 'yyyy-MM-dd')
}

/** The start of a YYYY-MM-DD day in local time (`new Date` would read it as UTC) */
export function fromFollowUpDate(date: string): Date {
  return parseISO(date)
}

/** The first line of the note's text, which may be empty */
export function getFirstLine(note: Note): string {
  return note.text.trim().split('\n')[0]
}

export function hasFollowUp(note: Note): note is FollowUpNote {
  return note.followUpDate !== undefined
}

/** The note with its follow-up moved to `date` and not yet done, or removed if there's no date */
export function setFollowUpDate(note: Note, date: string | undefined): Note {
  const { followUpDate: _date, followUpDone: _done, ...rest } = note
  return date === undefined ? rest as Note : { ...rest, followUpDate: date } as Note
}

export function toggleFollowUpDone(note: Note): Note {
  if (note.followUpDone === undefined) {
    return { ...note, followUpDone: Date.now() }
  }
  const { followUpDone: _done, ...rest } = note
  return rest as Note
}

/**
 * Follow-ups that are due (overdue ones included) and coming up, earliest first. One marked done
 * stays where it was for the rest of that day, so that it can be unmarked.
 */
export function getFollowUps(items: Item[], today: Date): { due: FollowUp[], upcoming: FollowUp[] } {
  const todayDate = toFollowUpDate(today)
  const lastDate = toFollowUpDate(addDays(today, UPCOMING_DAYS))

  const followUps = items
    .filter(item => isItem(item) && !item.archived && !item.deleted)
    .flatMap(item => item.notes
      .filter(hasFollowUp)
      .filter(note => (
        !note.archived
        && note.followUpDate <= lastDate
        && (note.followUpDone === undefined || isSameDay(new Date(note.followUpDone), today))
      ))
      .map(note => ({ item, note })))
    .sort((a, b) => (
      a.note.followUpDate.localeCompare(b.note.followUpDate)
      || compareItems(a.item, b.item)
    ))

  return {
    due: followUps.filter(({ note }) => note.followUpDate <= todayDate),
    upcoming: followUps.filter(({ note }) => note.followUpDate > todayDate),
  }
}

/** A short name for a follow-up's day, such as "Tomorrow", "Tue" or "5 Jan" */
export function formatFollowUpDate(followUpDate: string, today: Date): string {
  const date = fromFollowUpDate(followUpDate)
  const days = differenceInCalendarDays(date, today)
  if (days === 0) return 'Today'
  if (days === 1) return 'Tomorrow'
  if (days === -1) return 'Yesterday'
  if (Math.abs(days) < 7) return date.toLocaleDateString(undefined, { weekday: 'short' })
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  })
}

/** How many days ago the follow-up was due, or 0 if it's not late */
export function getDaysLate({ followUpDate, followUpDone }: FollowUpNote, today: Date): number {
  if (followUpDone !== undefined) return 0
  return Math.max(0, differenceInCalendarDays(today, fromFollowUpDate(followUpDate)))
}
