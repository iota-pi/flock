import { router, protectedProcedure } from '@vault/server'
import type { VaultAccountWithAuth } from '@vault/server'
import {
  MAX_PUSH_SUBSCRIPTIONS,
  SnoozeRemindersBodySchema,
  PushSubscriptionBodySchema,
  PushSubscriptionDeleteBodySchema,
  ReminderSettingsBodySchema,
} from 'src/shared/schemas/notifications'
import { AccountInputSchema } from '@vault/shared'
import { toZonedTime } from 'date-fns-tz'
import type { FlockAccountFields } from '../../types'
import { REMINDER_SCHEDULE_INDEX, REMINDERS_ON } from '../../flockDriver'
import { getReminders, getReminderTime } from '../../reminders'

function flockAccount(accountData: VaultAccountWithAuth): VaultAccountWithAuth & FlockAccountFields {
  return accountData as VaultAccountWithAuth & FlockAccountFields
}

/**
 * What a settings update does to the stored schedule. Apps from before `reminders` send only a
 * `reminderTime`, even when the user hasn't touched it: turning reminders off resets it to 08:00, and
 * syncing the time zone echoes the stored one. Only a different time with reminders on is an edit.
 */
function getScheduleUpdate(
  account: FlockAccountFields,
  { reminderEnabled, reminders, reminderTime }: Pick<FlockAccountFields, 'reminderEnabled' | 'reminders' | 'reminderTime'>,
): { set: Pick<FlockAccountFields, 'reminders' | 'reminderTime'>, remove: Array<keyof FlockAccountFields> } {
  if (reminders) {
    return { set: { reminders, reminderTime: reminders[0].time }, remove: [] }
  }
  if (!reminderEnabled || reminderTime === undefined || reminderTime === getReminderTime(account)) {
    return { set: {}, remove: [] }
  }
  return { set: { reminderTime }, remove: ['reminders'] }
}

/** Tomorrow's date in `timezone` as YYYY-MM-DD */
function getTomorrow(timezone: string): string {
  const zoned = toZonedTime(new Date(), timezone)
  const tomorrow = new Date(zoned.getFullYear(), zoned.getMonth(), zoned.getDate() + 1)
  const year = tomorrow.getFullYear()
  const month = String(tomorrow.getMonth() + 1).padStart(2, '0')
  const day = String(tomorrow.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Flock's account procedures (push subscriptions and reminders), merged into `accounts` in root.ts */
export const flockAccountsRouter = router({
  addPushSubscription: protectedProcedure
    .input(PushSubscriptionBodySchema)
    .mutation(async ({ ctx, input }) => {
      const existing = flockAccount(ctx.accountData).pushSubscriptions ?? []
      const incoming = {
        endpoint: input.endpoint,
        keys: input.keys,
      }
      // The newest subscription is the one a device is using now, so the oldest make way for it
      const next = existing.some(sub => sub.endpoint === incoming.endpoint)
        ? existing
        : [...existing, incoming].slice(-MAX_PUSH_SUBSCRIPTIONS)

      await ctx.vault.updateAccountData<FlockAccountFields>({
        account: input.account,
        pushSubscriptions: next,
      })

      return { success: true }
    }),

  deletePushSubscription: protectedProcedure
    .input(PushSubscriptionDeleteBodySchema)
    .mutation(async ({ ctx, input }) => {
      const existing = flockAccount(ctx.accountData).pushSubscriptions ?? []
      const next = existing.filter(sub => sub.endpoint !== input.endpoint)

      await ctx.vault.updateAccountData<FlockAccountFields>({
        account: input.account,
        pushSubscriptions: next,
      })

      return { success: true }
    }),

  getReminderSettings: protectedProcedure
    .input(AccountInputSchema)
    .query(async ({ ctx }) => {
      const account = flockAccount(ctx.accountData)
      return {
        success: true,
        reminderEnabled: account.reminderEnabled ?? false,
        reminders: getReminders(account),
        reminderTime: getReminderTime(account),
        reminderTimezone: account.reminderTimezone ?? 'UTC',
        snoozeRemindersUntil: account.snoozeRemindersUntil,
      }
    }),

  updateReminderSettings: protectedProcedure
    .input(ReminderSettingsBodySchema)
    .mutation(async ({ ctx, input }) => {
      const schedule = getScheduleUpdate(flockAccount(ctx.accountData), input)
      await ctx.vault.updateAccountData<FlockAccountFields>({
        account: input.account,
        reminderEnabled: input.reminderEnabled,
        ...schedule.set,
        reminderTimezone: input.reminderTimezone,
        // Keeps the account in the notifier's index exactly while its reminders are on
        ...(input.reminderEnabled ? { reminderIndex: REMINDERS_ON } : {}),
        remove: [...schedule.remove, ...(input.reminderEnabled ? [] : [REMINDER_SCHEDULE_INDEX.partitionKey])],
      })

      return { success: true }
    }),

  snoozeReminders: protectedProcedure
    .input(SnoozeRemindersBodySchema)
    .mutation(async ({ ctx, input }) => {
      let targetDate = input.snoozeUntilDate
      if (targetDate === undefined) {
        // Apps send this by themselves once today's prayers are done, so it mustn't cut a longer pause short
        const { reminderTimezone, snoozeRemindersUntil } = flockAccount(ctx.accountData)
        const tomorrow = getTomorrow(reminderTimezone ?? 'UTC')
        targetDate = snoozeRemindersUntil && snoozeRemindersUntil > tomorrow ? snoozeRemindersUntil : tomorrow
      }

      await ctx.vault.updateAccountData<FlockAccountFields>({
        account: input.account,
        snoozeRemindersUntil: targetDate,
      })

      return { success: true, snoozeRemindersUntil: targetDate }
    }),
})
