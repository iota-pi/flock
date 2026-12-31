import type { FlockAccountFields, Reminder } from './types'

export const DEFAULT_REMINDER_TIME = '08:00'

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]

/** The reminder time stored for apps that know of only one, which is also the schedule without `reminders` */
export function getReminderTime({ reminderTime }: Pick<FlockAccountFields, 'reminderTime'>): string {
  return reminderTime ?? DEFAULT_REMINDER_TIME
}

/** An account's reminders. One that has never stored a schedule has a single daily reminder. */
export function getReminders(account: Pick<FlockAccountFields, 'reminders' | 'reminderTime'>): Reminder[] {
  return account.reminders ?? [{ time: getReminderTime(account), days: [...EVERY_DAY] }]
}
