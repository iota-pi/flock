import { QueryCommand } from '@aws-sdk/lib-dynamodb'
import { flockAccountsRouter } from './flockAccounts'
import { hashSessionToken, SESSION_EXPIRY_MS } from '@vault/server'
import { createFlockDriver, FLOCK_TABLES } from '../../flockDriver'
import type { FlockAccountFields } from '../../types'

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]

const endpoint = (name: string) => `https://fcm.googleapis.com/fcm/send/${name}`

/** A stored account record with an active session for `session-token` */
function storedAccount(fields: Record<string, unknown> = {}) {
  return {
    account: 'acct-1',
    ...fields,
    sessions: [{ token: hashSessionToken('session-token'), expiry: Date.now() + SESSION_EXPIRY_MS }],
  }
}


function createContext(overrides?: { authToken?: string, sessionValid?: boolean }) {
  const sessionValid = overrides?.sessionValid ?? true
  const vault = {
    createAccount: vi.fn(async () => true),
    updateAccountData: vi.fn(async () => undefined),
    getAccountSalt: vi.fn(async () => 'salt-1'),
    getAccountRecord: vi.fn(async () => (sessionValid ? storedAccount({ metadata: { theme: 'light' } }) : undefined)),
    extendSession: vi.fn(async () => undefined),
  }

  return {
    authToken: overrides?.authToken ?? 'session-token',
    vault,
  }
}

describe('flockAccountsRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('updates snoozeRemindersUntil with specified date', async () => {
    const ctx = createContext()
    const caller = flockAccountsRouter.createCaller(ctx as any)

    const result = await caller.snoozeReminders({
      account: 'acct-1',
      snoozeUntilDate: '2026-09-25',
    })

    expect(result).toEqual({ success: true, snoozeRemindersUntil: '2026-09-25' })
    expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
      account: 'acct-1',
      snoozeRemindersUntil: '2026-09-25',
    })
  })

  it('derives tomorrow date in account timezone when snoozeUntilDate is omitted', async () => {
    const ctx = createContext()
    ctx.vault.getAccountRecord.mockResolvedValueOnce(storedAccount({
      account: 'acct-1',
      reminderTimezone: 'Australia/Sydney',
    }) as any)
    const caller = flockAccountsRouter.createCaller(ctx as any)

    const result = await caller.snoozeReminders({
      account: 'acct-1',
    })

    expect(result.success).toBe(true)
    expect(result.snoozeRemindersUntil).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
      account: 'acct-1',
      snoozeRemindersUntil: result.snoozeRemindersUntil,
    })
    expect(ctx.vault.getAccountRecord).toHaveBeenCalledTimes(1)
  })

  describe('snoozing without a date', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      // 2026-09-20 in Sydney, still 2026-09-19 in UTC
      vi.setSystemTime(new Date('2026-09-19T22:00:00Z'))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    async function snooze(stored: string | null | undefined, snoozeUntilDate?: string | null) {
      const ctx = createContext()
      ctx.vault.getAccountRecord.mockResolvedValueOnce(storedAccount({
        reminderTimezone: 'Australia/Sydney',
        snoozeRemindersUntil: stored,
      }) as any)
      const result = await flockAccountsRouter.createCaller(ctx as any).snoozeReminders({ account: 'acct-1', snoozeUntilDate })
      expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
        account: 'acct-1',
        snoozeRemindersUntil: result.snoozeRemindersUntil,
      })
      return result.snoozeRemindersUntil
    }

    it.each([
      { stored: undefined, expected: '2026-09-21' },
      { stored: null, expected: '2026-09-21' },
      { stored: '2026-09-01', expected: '2026-09-21' },
      { stored: '2026-09-21', expected: '2026-09-21' },
      { stored: '2026-10-04', expected: '2026-10-04' },
    ])('snoozes until $expected when $stored is stored', async ({ stored, expected }) => {
      expect(await snooze(stored)).toBe(expected)
    })

    it('replaces or clears a longer pause when given a date or null', async () => {
      expect(await snooze('2026-10-04', '2026-09-22')).toBe('2026-09-22')
      expect(await snooze('2026-10-04', null)).toBeNull()
    })
  })

  describe('single account read efficiency in protectedProcedure', () => {
    it('reads the account exactly once for addPushSubscription and merges existing subscriptions', async () => {
      const ctx = createContext()
      ctx.vault.getAccountRecord.mockResolvedValueOnce(storedAccount({
        account: 'acct-1',
        pushSubscriptions: [{ endpoint: endpoint('ep-1'), keys: { auth: 'a1', p256dh: 'p1' } }],
      }) as any)
      const caller = flockAccountsRouter.createCaller(ctx as any)

      const result = await caller.addPushSubscription({
        account: 'acct-1',
        endpoint: endpoint('ep-2'),
        keys: { auth: 'a2', p256dh: 'p2' },
      })

      expect(result).toEqual({ success: true })
      expect(ctx.vault.getAccountRecord).toHaveBeenCalledTimes(1)
      expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
        account: 'acct-1',
        pushSubscriptions: [
          { endpoint: endpoint('ep-1'), keys: { auth: 'a1', p256dh: 'p1' } },
          { endpoint: endpoint('ep-2'), keys: { auth: 'a2', p256dh: 'p2' } },
        ],
      })
    })

    it('reads the account exactly once for deletePushSubscription and filters existing subscriptions', async () => {
      const ctx = createContext()
      ctx.vault.getAccountRecord.mockResolvedValueOnce(storedAccount({
        account: 'acct-1',
        pushSubscriptions: [
          { endpoint: endpoint('ep-1'), keys: { auth: 'a1', p256dh: 'p1' } },
          { endpoint: endpoint('ep-2'), keys: { auth: 'a2', p256dh: 'p2' } },
        ],
      }) as any)
      const caller = flockAccountsRouter.createCaller(ctx as any)

      const result = await caller.deletePushSubscription({
        account: 'acct-1',
        endpoint: endpoint('ep-1'),
      })

      expect(result).toEqual({ success: true })
      expect(ctx.vault.getAccountRecord).toHaveBeenCalledTimes(1)
      expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
        account: 'acct-1',
        pushSubscriptions: [{ endpoint: endpoint('ep-2'), keys: { auth: 'a2', p256dh: 'p2' } }],
      })
    })

    it('reads the account exactly once for getReminderSettings', async () => {
      const ctx = createContext()
      ctx.vault.getAccountRecord.mockResolvedValueOnce(storedAccount({
        account: 'acct-1',
        reminderEnabled: true,
        reminderTime: '09:30',
        reminderTimezone: 'America/New_York',
        snoozeRemindersUntil: '2026-10-01',
      }) as any)
      const caller = flockAccountsRouter.createCaller(ctx as any)

      const result = await caller.getReminderSettings({ account: 'acct-1' })

      expect(result).toEqual({
        success: true,
        reminderEnabled: true,
        reminders: [{ time: '09:30', days: EVERY_DAY }],
        reminderTime: '09:30',
        reminderTimezone: 'America/New_York',
        snoozeRemindersUntil: '2026-10-01',
      })
      expect(ctx.vault.getAccountRecord).toHaveBeenCalledTimes(1)
    })
  })

  describe('addPushSubscription limits', () => {
    const keys = { auth: 'a', p256dh: 'p' }

    it.each([
      'http://fcm.googleapis.com/fcm/send/x',
      'https://169.254.169.254/latest/meta-data',
      'https://evil.example.com/fcm/send/x',
      'https://fcm.googleapis.com.evil.example.com/x',
      'https://fcm.googleapis.com:8443/fcm/send/x',
      'https://user:pass@fcm.googleapis.com/fcm/send/x',
      'not a url',
      `https://fcm.googleapis.com/fcm/send/${'x'.repeat(1024)}`,
    ])('rejects the endpoint %s', async badEndpoint => {
      const ctx = createContext()
      const caller = flockAccountsRouter.createCaller(ctx as any)

      await expect(caller.addPushSubscription({ account: 'acct-1', endpoint: badEndpoint, keys })).rejects.toThrow()
      expect(ctx.vault.updateAccountData).not.toHaveBeenCalled()
    })

    it('rejects oversized keys', async () => {
      const ctx = createContext()
      const caller = flockAccountsRouter.createCaller(ctx as any)

      await expect(caller.addPushSubscription({
        account: 'acct-1',
        endpoint: endpoint('x'),
        keys: { auth: 'a', p256dh: 'p'.repeat(129) },
      })).rejects.toThrow()
      expect(ctx.vault.updateAccountData).not.toHaveBeenCalled()
    })

    it.each([
      'https://updates.push.services.mozilla.com/wpush/v2/x',
      'https://web.push.apple.com/x',
      'https://wns2-par02p.notify.windows.com/w/?token=x',
    ])('accepts the push service endpoint %s', async goodEndpoint => {
      const ctx = createContext()
      const caller = flockAccountsRouter.createCaller(ctx as any)

      await expect(caller.addPushSubscription({ account: 'acct-1', endpoint: goodEndpoint, keys })).resolves.toEqual({ success: true })
    })

    it('keeps only the newest 10 subscriptions', async () => {
      const ctx = createContext()
      const existing = Array.from({ length: 10 }, (_, i) => ({ endpoint: endpoint(`old-${i}`), keys }))
      ctx.vault.getAccountRecord.mockResolvedValueOnce(storedAccount({ pushSubscriptions: existing }) as any)
      const caller = flockAccountsRouter.createCaller(ctx as any)

      await caller.addPushSubscription({ account: 'acct-1', endpoint: endpoint('new'), keys })

      expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
        account: 'acct-1',
        pushSubscriptions: [...existing.slice(1), { endpoint: endpoint('new'), keys }],
      })
    })
  })

  describe('updateReminderSettings', () => {
    const settings = { account: 'acct-1', reminderTime: '07:30', reminderTimezone: 'Australia/Sydney' }

    it('puts the account in the reminder index when reminders are turned on', async () => {
      const ctx = createContext()
      const caller = flockAccountsRouter.createCaller(ctx as any)

      await caller.updateReminderSettings({ ...settings, reminderEnabled: true })

      expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
        ...settings,
        reminderEnabled: true,
        reminderIndex: 'on',
        remove: ['reminders'],
      })
    })

    it('takes the account out of the index when reminders are turned off', async () => {
      const ctx = createContext()
      const caller = flockAccountsRouter.createCaller(ctx as any)

      await caller.updateReminderSettings({ ...settings, reminderEnabled: false })

      expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
        account: settings.account,
        reminderTimezone: settings.reminderTimezone,
        reminderEnabled: false,
        remove: ['reminderIndex'],
      })
    })
  })

  describe('the reminder schedule, stored in DynamoDB', () => {
    const vault = createFlockDriver()
    const reminders = [{ time: '07:15', days: [1, 3, 5] }, { time: '20:30', days: [0] }]

    afterAll(() => {
      vault.client.destroy()
    })

    /** An account in DynamoDB with these reminder fields, and a caller logged in to it */
    async function createStoredAccount(fields: Partial<FlockAccountFields> = {}) {
      const account = `reminders-${crypto.randomUUID()}`
      await vault.createAccount({ account, authToken: 'auth', salt: 'salt', iterations: 1000 })
      await vault.updateAccountData<FlockAccountFields>({ account, sessions: storedAccount().sessions, ...fields })
      const caller = flockAccountsRouter.createCaller({ authToken: 'session-token', vault } as any)
      const update = (settings: Pick<Parameters<typeof caller.updateReminderSettings>[0], 'reminderEnabled' | 'reminders' | 'reminderTime'>) => (
        caller.updateReminderSettings({ account, reminderTimezone: 'Australia/Sydney', ...settings })
      )
      const stored = async () => {
        const record = await vault.getAccountRecord({ account }) as FlockAccountFields | undefined
        return { reminders: record?.reminders, reminderTime: record?.reminderTime }
      }
      return { account, caller, update, stored }
    }

    it('stores a schedule, with its first time as reminderTime, and returns it', async () => {
      const { account, caller, update, stored } = await createStoredAccount()

      await update({ reminderEnabled: true, reminders, reminderTime: '12:00' })

      expect(await stored()).toEqual({ reminders, reminderTime: '07:15' })
      expect(await caller.getReminderSettings({ account })).toEqual({
        success: true,
        reminderEnabled: true,
        reminders,
        reminderTime: '07:15',
        reminderTimezone: 'Australia/Sydney',
        snoozeRemindersUntil: undefined,
      })
    })

    it('stores a schedule sent while turning reminders off', async () => {
      const { update, stored } = await createStoredAccount()

      await update({ reminderEnabled: false, reminders })

      expect(await stored()).toEqual({ reminders, reminderTime: '07:15' })
    })

    it.each([
      { name: 'an older app turns reminders off, resetting the time', sent: { reminderEnabled: false, reminderTime: '08:00' } },
      { name: 'reminders are turned off without a time', sent: { reminderEnabled: false } },
      { name: 'an older app echoes the time', sent: { reminderEnabled: true, reminderTime: '07:15' } },
      { name: 'no time is sent', sent: { reminderEnabled: true } },
    ])('keeps the schedule when $name', async ({ sent }) => {
      const { account, caller, update, stored } = await createStoredAccount({ reminders, reminderTime: '07:15' })

      await update(sent)

      expect(await stored()).toEqual({ reminders, reminderTime: '07:15' })
      expect(await caller.getReminderSettings({ account })).toMatchObject({
        reminderEnabled: sent.reminderEnabled,
        reminderTimezone: 'Australia/Sydney',
      })
    })

    it('replaces the schedule when an older app picks a different time', async () => {
      const { account, caller, update, stored } = await createStoredAccount({ reminders, reminderTime: '07:15' })

      await update({ reminderEnabled: true, reminderTime: '09:00' })

      expect(await stored()).toEqual({ reminders: undefined, reminderTime: '09:00' })
      expect((await caller.getReminderSettings({ account })).reminders).toEqual([{ time: '09:00', days: EVERY_DAY }])
    })

    it('takes a missing stored time as 08:00', async () => {
      const ctx = createContext()
      const caller = flockAccountsRouter.createCaller(ctx as any)

      expect(await caller.getReminderSettings({ account: 'acct-1' })).toMatchObject({
        reminders: [{ time: '08:00', days: EVERY_DAY }],
        reminderTime: '08:00',
      })
      await caller.updateReminderSettings({
        account: 'acct-1',
        reminderEnabled: true,
        reminderTime: '08:00',
        reminderTimezone: 'UTC',
      })
      expect(ctx.vault.updateAccountData).toHaveBeenCalledWith({
        account: 'acct-1',
        reminderEnabled: true,
        reminderTimezone: 'UTC',
        reminderIndex: 'on',
        remove: [],
      })
    })

    it("puts the schedule in the notifier's index while reminders are on", async () => {
      const { account, update } = await createStoredAccount()
      const indexed = async () => {
        const items: Array<Record<string, unknown>> = []
        let ExclusiveStartKey: Record<string, unknown> | undefined
        do {
          const page = await vault.client.send(new QueryCommand({
            TableName: FLOCK_TABLES.accounts,
            IndexName: 'ReminderScheduleIndex',
            KeyConditionExpression: 'reminderIndex = :on',
            ExpressionAttributeValues: { ':on': 'on' },
            ExclusiveStartKey,
          }))
          items.push(...(page.Items ?? []))
          ExclusiveStartKey = page.LastEvaluatedKey
        } while (ExclusiveStartKey)
        return items.find(item => item.account === account)
      }

      await update({ reminderEnabled: true, reminders })
      expect(await indexed()).toMatchObject({ reminders, reminderTime: '07:15', reminderTimezone: 'Australia/Sydney' })

      await update({ reminderEnabled: false })
      expect(await indexed()).toBeUndefined()
    })
  })
})
