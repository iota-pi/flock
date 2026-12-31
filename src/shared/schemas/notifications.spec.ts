import { isKnownTimeZone, ReminderSettingsBodySchema } from './notifications'

describe('ReminderSettingsBodySchema', () => {
  const valid = { account: 'abcd1234', reminderEnabled: true, reminderTime: '08:00', reminderTimezone: 'Australia/Sydney' }

  it('accepts real settings', () => {
    expect(ReminderSettingsBodySchema.safeParse(valid).success).toBe(true)
  })

  it.each(['00:00', '23:59', '12:30'])('accepts the time %s', reminderTime => {
    expect(ReminderSettingsBodySchema.safeParse({ ...valid, reminderTime }).success).toBe(true)
  })

  it.each(['24:00', '12:60', '8:00 ', 'ab:cd', '0800', ''])('rejects the time %j', reminderTime => {
    expect(ReminderSettingsBodySchema.safeParse({ ...valid, reminderTime }).success).toBe(false)
  })

  it('accepts no time, with or without reminders', () => {
    const { reminderTime: _, ...rest } = valid
    expect(ReminderSettingsBodySchema.safeParse(rest).success).toBe(true)
    expect(ReminderSettingsBodySchema.safeParse({ ...rest, reminders: [{ time: '08:15', days: [1] }] }).success).toBe(true)
  })

  const times = ['00:00', '01:15', '02:30', '03:45', '04:00', '05:00', '06:00', '23:45', '12:00']
  const reminders = (count: number) => times.slice(0, count).map(time => ({ time, days: [0, 6] }))

  it.each([
    ['one reminder', reminders(1)],
    ['8 reminders', reminders(8)],
    ['every day', [{ time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] }]],
  ])('accepts %s', (_, value) => {
    expect(ReminderSettingsBodySchema.safeParse({ ...valid, reminders: value }).success).toBe(true)
  })

  it.each([
    ['no reminders', []],
    ['9 reminders', reminders(9)],
    ['two at the same time', [{ time: '08:00', days: [1] }, { time: '08:00', days: [2] }]],
    ['a time between the 15-minute steps', [{ time: '08:10', days: [1] }]],
    ['an impossible time', [{ time: '24:00', days: [1] }]],
    ['no days', [{ time: '08:00', days: [] }]],
    ['a repeated day', [{ time: '08:00', days: [1, 1] }]],
    ['day 7', [{ time: '08:00', days: [7] }]],
    ['a negative day', [{ time: '08:00', days: [-1] }]],
    ['a fractional day', [{ time: '08:00', days: [1.5] }]],
    ['null', null],
  ])('rejects %s', (_, value) => {
    expect(ReminderSettingsBodySchema.safeParse({ ...valid, reminders: value }).success).toBe(false)
  })

  it.each(['Nope/Zone', '', 'x'.repeat(65)])('rejects the time zone %j', reminderTimezone => {
    expect(ReminderSettingsBodySchema.safeParse({ ...valid, reminderTimezone }).success).toBe(false)
  })

  it('rejects an oversized account ID', () => {
    expect(ReminderSettingsBodySchema.safeParse({ ...valid, account: 'a'.repeat(65) }).success).toBe(false)
  })
})

describe('isKnownTimeZone', () => {
  // Intl.supportedValuesOf('timeZone') leaves out UTC and lists only one of the two names for Kolkata
  it.each(['UTC', 'Asia/Calcutta', 'Asia/Kolkata', 'Australia/Sydney'])('accepts %s', timeZone => {
    expect(isKnownTimeZone(timeZone)).toBe(true)
  })

  it('rejects a made-up zone', () => {
    expect(isKnownTimeZone('Mars/Olympus_Mons')).toBe(false)
  })
})
