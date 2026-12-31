import type { Reminder } from '../vault/types'

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** The notifier runs at these steps */
const STEP_MINUTES = 15
const STEPS_PER_DAY = 24 * 60 / STEP_MINUTES

function getTimeAtStep(step: number): string {
  const minutes = step * STEP_MINUTES
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** Every time a reminder can have, as HH:MM */
export const REMINDER_TIMES = Array.from({ length: STEPS_PER_DAY }, (_, step) => getTimeAtStep(step))

/** A 24-hour HH:MM as shown to the user, such as "8:15 am" */
export function formatReminderTime(time: string): string {
  const [hour, minute] = time.split(':')
  return `${Number(hour) % 12 || 12}:${minute} ${Number(hour) < 12 ? 'am' : 'pm'}`
}

/** Moves a time from before reminders had 15-minute steps to the nearest one on the same day */
function roundTime(time: string): string {
  const [hour, minute] = time.split(':').map(Number)
  const step = Math.round((hour * 60 + minute) / STEP_MINUTES)
  return getTimeAtStep(Math.min(step, STEPS_PER_DAY - 1))
}

export function sortReminders(reminders: Reminder[]): Reminder[] {
  return reminders
    .map(({ time, days }) => ({ time, days: [...days].sort((a, b) => a - b) }))
    .sort((a, b) => a.time.localeCompare(b.time))
}

/** The stored schedule in a form that can be edited and saved */
export function normaliseReminders(reminders: Reminder[]): Reminder[] {
  return sortReminders(reminders.map(({ time, days }) => ({ time: roundTime(time), days })))
}

const USUAL_TIMES = ['08:00', '12:00', '18:00', '21:00']

/** A daily reminder at a time that none of the others have */
export function createReminder(others: Reminder[]): Reminder {
  const taken = new Set(others.map(({ time }) => time))
  const time = [...USUAL_TIMES, ...REMINDER_TIMES].find(option => !taken.has(option)) ?? USUAL_TIMES[0]
  return { time, days: DAY_NAMES.map((_, day) => day) }
}
