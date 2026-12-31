import { getLocalDateString, handler, isReminderDue, isReminderSnoozed } from './enqueuer'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { SQSClient } from '@aws-sdk/client-sqs'

const queryMock = vi.fn()
const sqsSendMock = vi.fn()

// The enqueuer creates its clients on import, so intercept what they send
beforeEach(() => {
  vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(queryMock)
  vi.spyOn(SQSClient.prototype, 'send').mockImplementation(sqsSendMock)
})

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]

describe('isReminderDue', () => {
  const daily = (time: string) => ({ time, days: EVERY_DAY })

  it('returns true when current local time exactly matches reminder time', () => {
    // 2026-08-05 08:00 UTC
    const nowUtc = new Date('2026-08-05T08:00:00Z')
    expect(isReminderDue(nowUtc, daily('08:00'), 'UTC')).toBe(true)
  })

  it('returns true when current local time is within the 15-minute cron window', () => {
    // 2026-08-05 08:05 UTC (5 minutes after 08:00 reminder)
    const nowUtc1 = new Date('2026-08-05T08:05:00Z')
    expect(isReminderDue(nowUtc1, daily('08:00'), 'UTC')).toBe(true)

    // 2026-08-05 08:14 UTC (14 minutes after 08:00 reminder)
    const nowUtc2 = new Date('2026-08-05T08:14:59Z')
    expect(isReminderDue(nowUtc2, daily('08:00'), 'UTC')).toBe(true)
  })

  it('returns false when current local time is outside the 15-minute cron window', () => {
    // 2026-08-05 08:15 UTC (15 minutes after 08:00 reminder)
    const nowUtc1 = new Date('2026-08-05T08:15:00Z')
    expect(isReminderDue(nowUtc1, daily('08:00'), 'UTC')).toBe(false)

    // 2026-08-05 07:59 UTC (1 minute before 08:00 reminder)
    const nowUtc2 = new Date('2026-08-05T07:59:59Z')
    expect(isReminderDue(nowUtc2, daily('08:00'), 'UTC')).toBe(false)
  })

  it('correctly handles timezones', () => {
    // 2026-08-05 22:00:00Z corresponds to 2026-08-06 08:00:00 AEST (UTC+10)
    const nowUtc = new Date('2026-08-05T22:00:00Z')
    expect(isReminderDue(nowUtc, daily('08:00'), 'Australia/Sydney')).toBe(true)
    expect(isReminderDue(nowUtc, daily('22:00'), 'UTC')).toBe(true)
    expect(isReminderDue(nowUtc, daily('08:00'), 'UTC')).toBe(false)
  })

  it('handles midnight wrap-around', () => {
    // 2026-08-06 00:05 UTC (10 minutes after 23:55 reminder)
    const nowUtc = new Date('2026-08-06T00:05:00Z')
    expect(isReminderDue(nowUtc, daily('23:55'), 'UTC')).toBe(true)
  })

  it('supports custom windowMinutes interval', () => {
    // 2026-08-05 08:04 UTC (4 minutes after 08:00 reminder)
    const nowUtc = new Date('2026-08-05T08:04:00Z')
    // With a 5 minute window: 4 < 5 -> true
    expect(isReminderDue(nowUtc, daily('08:00'), 'UTC', 5)).toBe(true)

    // 2026-08-05 08:06 UTC (6 minutes after 08:00 reminder)
    const nowUtc6 = new Date('2026-08-05T08:06:00Z')
    // With a 5 minute window: 6 < 5 -> false
    expect(isReminderDue(nowUtc6, daily('08:00'), 'UTC', 5)).toBe(false)
  })

  it('returns false for invalid time formats or timezones', () => {
    const nowUtc = new Date('2026-08-05T08:00:00Z')
    expect(isReminderDue(nowUtc, daily('invalid'), 'UTC')).toBe(false)
    expect(isReminderDue(nowUtc, daily('08:00'), 'Invalid/Timezone')).toBe(false)
  })

  // 2026-08-05 is a Wednesday (3)
  it.each([
    { name: 'the day in UTC', now: '2026-08-05T08:00:00Z', time: '08:00', timezone: 'UTC', day: 3 },
    { name: 'a zone already on the next day', now: '2026-08-05T22:00:00Z', time: '08:00', timezone: 'Australia/Sydney', day: 4 },
    { name: 'a zone still on the day before', now: '2026-08-05T02:00:00Z', time: '22:00', timezone: 'America/New_York', day: 2 },
    { name: 'exactly midnight, which starts its day', now: '2026-08-06T00:00:00Z', time: '00:00', timezone: 'UTC', day: 4 },
    { name: 'a window that crosses midnight', now: '2026-08-06T00:05:00Z', time: '23:55', timezone: 'UTC', day: 3 },
    { name: 'a window that crosses midnight into Sunday', now: '2026-08-09T00:05:00Z', time: '23:55', timezone: 'UTC', day: 6 },
    { name: 'a window that crosses midnight out of Sunday', now: '2026-08-10T00:05:00Z', time: '23:55', timezone: 'UTC', day: 0 },
  ])('matches only the scheduled weekday: $name', ({ now, time, timezone, day }) => {
    const matching = EVERY_DAY.filter(d => isReminderDue(new Date(now), { time, days: [d] }, timezone))
    expect(matching).toEqual([day])
  })
})

describe('isReminderSnoozed', () => {
  it('returns true when current local date is strictly before snoozeRemindersUntil', () => {
    // 2026-09-20 08:00 UTC, snoozed until 2026-09-21
    const nowUtc = new Date('2026-09-20T08:00:00Z')
    expect(isReminderSnoozed(nowUtc, 'UTC', '2026-09-21')).toBe(true)
  })

  it('returns false when current local date matches or exceeds snoozeRemindersUntil', () => {
    // 2026-09-21 08:00 UTC, snoozed until 2026-09-21
    const nowUtc = new Date('2026-09-21T08:00:00Z')
    expect(isReminderSnoozed(nowUtc, 'UTC', '2026-09-21')).toBe(false)

    // 2026-09-22 08:00 UTC, snoozed until 2026-09-21
    const laterUtc = new Date('2026-09-22T08:00:00Z')
    expect(isReminderSnoozed(laterUtc, 'UTC', '2026-09-21')).toBe(false)
  })

  it('returns false when snoozeRemindersUntil is undefined or null', () => {
    const nowUtc = new Date('2026-09-20T08:00:00Z')
    expect(isReminderSnoozed(nowUtc, 'UTC', undefined)).toBe(false)
  })

  it('correctly respects timezone boundaries', () => {
    // 2026-09-19 23:00:00Z is 2026-09-20 09:00:00 AEST (UTC+10)
    const nowUtc = new Date('2026-09-19T23:00:00Z')

    // In UTC, today is 2026-09-19. If snoozed until 2026-09-20, in UTC today < 2026-09-20 is true
    expect(isReminderSnoozed(nowUtc, 'UTC', '2026-09-20')).toBe(true)

    // But in Australia/Sydney, today is 2026-09-20. So 2026-09-20 < 2026-09-20 is false (snooze expired!)
    expect(isReminderSnoozed(nowUtc, 'Australia/Sydney', '2026-09-20')).toBe(false)

    // And in Australia/Sydney, if snoozed until 2026-09-21, 2026-09-20 < 2026-09-21 is true
    expect(isReminderSnoozed(nowUtc, 'Australia/Sydney', '2026-09-21')).toBe(true)
  })

  it('returns false gracefully for invalid timezone', () => {
    const nowUtc = new Date('2026-09-20T08:00:00Z')
    expect(isReminderSnoozed(nowUtc, 'Invalid/Timezone', '2026-09-21')).toBe(false)
  })
})

describe('getLocalDateString', () => {
  it('formats the date in the given timezone', () => {
    const nowUtc = new Date('2026-09-19T23:00:00Z')
    expect(getLocalDateString(nowUtc, 'UTC')).toBe('2026-09-19')
    expect(getLocalDateString(nowUtc, 'Australia/Sydney')).toBe('2026-09-20')
  })
})

describe('handler', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    // 08:00 in Sydney on 2026-09-20
    vi.setSystemTime(new Date('2026-09-19T22:00:00Z'))
    process.env = { ...originalEnv, PUSH_NOTIFICATIONS_QUEUE_URL: 'https://sqs.example.com/queue' }
    sqsSendMock.mockResolvedValue({ Failed: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
    process.env = originalEnv
  })

  const subscription = (endpoint: string) => ({
    endpoint: `https://fcm.googleapis.com/fcm/send/${endpoint}`,
    keys: { auth: 'a', p256dh: 'p' },
  })

  it('enqueues one message per subscription with a daily topic', async () => {
    queryMock.mockResolvedValue({
      Items: [
        {
          account: 'user-1',
          pushSubscriptions: [subscription('phone'), subscription('laptop')],
          reminderTime: '08:00',
          reminderTimezone: 'Australia/Sydney',
        },
        {
          account: 'user-2',
          pushSubscriptions: [subscription('other')],
          reminderTime: '12:00',
          reminderTimezone: 'Australia/Sydney',
        },
      ],
    })

    await handler()

    expect(sqsSendMock).toHaveBeenCalledTimes(1)
    const entries = sqsSendMock.mock.calls[0][0].input.Entries as Array<{ Id: string, MessageBody: string }>
    expect(entries.map(entry => entry.Id)).toEqual(['0', '1'])
    expect(entries.map(entry => JSON.parse(entry.MessageBody))).toEqual([
      { accountId: 'user-1', subscription: subscription('phone'), topic: 'reminder-2026-09-20' },
      { accountId: 'user-1', subscription: subscription('laptop'), topic: 'reminder-2026-09-20' },
    ])
  })

  const reminderAccount = (account: string, pushSubscriptions: Array<{ endpoint: string }>) => ({
    account,
    pushSubscriptions,
    reminderTime: '08:00',
    reminderTimezone: 'Australia/Sydney',
  })

  it('splits more than 10 subscriptions across batches', async () => {
    queryMock.mockResolvedValue({
      Items: [
        reminderAccount('user-1', Array.from({ length: 6 }, (_, i) => subscription(`a-${i}`))),
        reminderAccount('user-2', Array.from({ length: 6 }, (_, i) => subscription(`b-${i}`))),
      ],
    })

    await handler()

    expect(sqsSendMock).toHaveBeenCalledTimes(2)
    expect(sqsSendMock.mock.calls[0][0].input.Entries).toHaveLength(10)
    expect(sqsSendMock.mock.calls[1][0].input.Entries).toHaveLength(2)
  })

  it('skips endpoints that are not known push services', async () => {
    queryMock.mockResolvedValue({
      Items: [reminderAccount('user-1', [
        { endpoint: 'http://169.254.169.254/latest/meta-data', keys: { auth: 'a', p256dh: 'p' } },
        subscription('phone'),
      ])],
    })

    await handler()

    const entries = sqsSendMock.mock.calls[0][0].input.Entries as Array<{ MessageBody: string }>
    expect(entries.map(entry => JSON.parse(entry.MessageBody).subscription)).toEqual([subscription('phone')])
  })

  it('reads the accounts from the reminder index, page by page, rather than scanning', async () => {
    queryMock
      .mockResolvedValueOnce({ Items: [reminderAccount('user-1', [subscription('a')])], LastEvaluatedKey: { account: 'user-1' } })
      .mockResolvedValueOnce({ Items: [reminderAccount('user-2', [subscription('b')])] })

    await handler()

    const inputs = queryMock.mock.calls.map(call => call[0])
    expect(inputs.every(command => command instanceof QueryCommand)).toBe(true)
    expect(inputs[0].input).toMatchObject({
      IndexName: 'ReminderScheduleIndex',
      KeyConditionExpression: '#index = :on',
      ExpressionAttributeNames: { '#index': 'reminderIndex' },
      ExpressionAttributeValues: { ':on': 'on' },
    })
    expect(inputs[1].input.ExclusiveStartKey).toEqual({ account: 'user-1' })
    const entries = sqsSendMock.mock.calls[0][0].input.Entries as Array<{ MessageBody: string }>
    expect(entries.map(entry => JSON.parse(entry.MessageBody).accountId)).toEqual(['user-1', 'user-2'])
  })

  it('sends to at most the newest 10 subscriptions of an account', async () => {
    queryMock.mockResolvedValue({
      Items: [reminderAccount('user-1', Array.from({ length: 12 }, (_, i) => subscription(`sub-${i}`)))],
    })

    await handler()

    const entries = sqsSendMock.mock.calls.flatMap(call => call[0].input.Entries) as Array<{ MessageBody: string }>
    expect(entries.map(entry => JSON.parse(entry.MessageBody).subscription.endpoint)).toEqual(
      Array.from({ length: 10 }, (_, i) => subscription(`sub-${i + 2}`).endpoint),
    )
  })

  describe('schedules', () => {
    // The handler runs at 08:00 on Sunday 2026-09-20 in Sydney
    const scheduled = (account: string, fields: Record<string, unknown>) => ({
      account,
      pushSubscriptions: [subscription(account)],
      reminderTimezone: 'Australia/Sydney',
      ...fields,
    })

    async function sentAt(now: string, items: Array<Record<string, unknown>>) {
      vi.setSystemTime(new Date(now))
      sqsSendMock.mockClear()
      queryMock.mockResolvedValue({ Items: items })
      await handler()
      const entries = sqsSendMock.mock.calls.flatMap(call => call[0].input.Entries) as Array<{ MessageBody: string }>
      return entries.map(entry => JSON.parse(entry.MessageBody) as { accountId: string, topic: string })
    }

    const SUNDAY_8AM = '2026-09-19T22:00:00Z'

    it('sends on the days of the schedule, whatever reminderTime says', async () => {
      const sent = await sentAt(SUNDAY_8AM, [
        scheduled('sunday', { reminders: [{ time: '08:00', days: [0] }], reminderTime: '12:00' }),
        scheduled('saturday', { reminders: [{ time: '08:00', days: [6] }], reminderTime: '08:00' }),
        scheduled('later', { reminders: [{ time: '08:15', days: [0] }], reminderTime: '08:00' }),
      ])

      expect(sent.map(message => message.accountId)).toEqual(['sunday'])
    })

    it("sends each of a day's reminders, all with the day's topic", async () => {
      const account = scheduled('user-1', { reminders: [{ time: '08:00', days: [0] }, { time: '20:30', days: [0, 3] }] })
      const message = { accountId: 'user-1', subscription: subscription('user-1'), topic: 'reminder-2026-09-20' }

      expect(await sentAt(SUNDAY_8AM, [account])).toEqual([message])
      expect(await sentAt('2026-09-20T02:00:00Z', [account])).toEqual([])
      expect(await sentAt('2026-09-20T10:30:00Z', [account])).toEqual([message])
    })

    it('sends once per subscription when two reminders match the same run', async () => {
      process.env.NOTIFIER_CRON_INTERVAL_MINUTES = '30'
      const account = scheduled('user-1', { reminders: [{ time: '08:00', days: [0] }, { time: '08:15', days: [0] }] })

      expect(await sentAt('2026-09-19T22:15:00Z', [account])).toHaveLength(1)
    })

    it('treats an account without a schedule as one daily reminder, at 08:00 by default', async () => {
      const accounts = [
        scheduled('default', {}),
        scheduled('same-time', { reminderTime: '08:00' }),
        scheduled('other-time', { reminderTime: '09:00' }),
      ]

      expect((await sentAt(SUNDAY_8AM, accounts)).map(message => message.accountId)).toEqual(['default', 'same-time'])
      expect((await sentAt('2026-09-20T22:00:00Z', accounts)).map(message => message.accountId)).toEqual(['default', 'same-time'])
    })

    it('sends nothing while the account is snoozed', async () => {
      const account = scheduled('user-1', { reminders: [{ time: '08:00', days: [0] }], snoozeRemindersUntil: '2026-09-21' })

      expect(await sentAt(SUNDAY_8AM, [account])).toEqual([])
    })

    it.each([
      ['a schedule that is not a list', { reminders: 'daily' }],
      ['an empty schedule', { reminders: [] }],
      ['a reminder without days', { reminders: [{ time: '08:00', days: [0] }, { time: '09:00' }] }],
      ['a null reminder', { reminders: [null] }],
      ['a time that is not a string', { reminders: [{ time: 800, days: [0] }] }],
      ['an unknown time zone', { reminders: [{ time: '08:00', days: [0] }], reminderTimezone: 'Nope/Zone' }],
      ['a reminderTime that is not a time', { reminderTime: 'morning' }],
      ['subscriptions that are not a list', { pushSubscriptions: 'phone' }],
      ['a null subscription', { pushSubscriptions: [null] }],
    ])('skips only the account with %s', async (_, fields) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})

      const sent = await sentAt(SUNDAY_8AM, [scheduled('malformed', fields), scheduled('good', {})])

      expect(sent.map(message => message.accountId)).toEqual(['good'])
    })
  })
})
