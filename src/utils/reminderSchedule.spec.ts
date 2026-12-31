import { ReminderSchema } from '../shared/schemas/notifications'
import { createReminder, formatReminderTime, normaliseReminders, REMINDER_TIMES } from './reminderSchedule'

const everyDay = [0, 1, 2, 3, 4, 5, 6]

describe('reminderSchedule', () => {
  it('offers only times the server accepts', () => {
    expect(REMINDER_TIMES).toHaveLength(96)
    REMINDER_TIMES.forEach(time => {
      expect(ReminderSchema.safeParse({ time, days: [0] }).success).toBe(true)
    })
  })

  it('formats times', () => {
    expect(['00:00', '08:15', '12:30', '23:45'].map(formatReminderTime))
      .toEqual(['12:00 am', '8:15 am', '12:30 pm', '11:45 pm'])
  })

  it('rounds older times to a step on the same day', () => {
    const round = (time: string) => normaliseReminders([{ time, days: everyDay }])[0].time
    expect(['08:15', '08:07', '08:08', '08:55', '23:59'].map(round))
      .toEqual(['08:15', '08:00', '08:15', '09:00', '23:45'])
  })

  it('sorts reminders and their days', () => {
    expect(normaliseReminders([{ time: '20:00', days: [3, 1] }, { time: '07:30', days: [0] }]))
      .toEqual([{ time: '07:30', days: [0] }, { time: '20:00', days: [1, 3] }])
  })

  it('creates daily reminders at times that are free', () => {
    const reminders = [createReminder([])]
    for (let i = 1; i < 8; i += 1) reminders.push(createReminder(reminders))
    expect(new Set(reminders.map(({ time }) => time)).size).toBe(8)
    expect(reminders[0]).toEqual({ time: '08:00', days: everyDay })
  })
})
