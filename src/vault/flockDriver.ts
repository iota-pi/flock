import DynamoDriver, { resolveVaultTableNames, type AccountIndex } from '@vault/server/dynamo'
import { FLOCK_DATA_VERSION } from '../shared/flockDataVersion'
import { DEFAULT_REMINDER_TIME } from './reminders'
import type { FlockAccountFields } from './types'

export const FLOCK_TABLES = resolveVaultTableNames({}, {
  accounts: 'FlockAccounts',
  items: 'FlockItems',
  syncLog: 'FlockSyncLog',
  loginThrottle: 'FlockLoginThrottle',
})

const FLOCK_ACCOUNT_DEFAULTS: FlockAccountFields & { dataVersion: number } = {
  // New accounts have nothing to migrate: they're created with Argon2id and a random data key
  dataVersion: FLOCK_DATA_VERSION,
  pushSubscriptions: [],
  reminderEnabled: false,
  reminderTime: DEFAULT_REMINDER_TIME,
  reminderTimezone: 'UTC',
}

/**
 * The accounts with reminders on, which the notifier reads instead of scanning every account. Only
 * accounts that have `reminderIndex` are in it, and they all have the same value, so one query
 * returns them all with just what the notifier needs. sst.config.ts declares the same index.
 */
export const REMINDER_SCHEDULE_INDEX: AccountIndex = {
  name: 'ReminderScheduleIndex',
  partitionKey: 'reminderIndex',
  attributes: ['pushSubscriptions', 'reminders', 'reminderTime', 'reminderTimezone', 'snoozeRemindersUntil'],
}

/**
 * The index the notifier read before REMINDER_SCHEDULE_INDEX, without `reminders`. Nothing reads it
 * now, but the notifier already running does until a deploy replaces it. Remove it, here and in
 * sst.config.ts, in a deploy after the one that ships the notifier's switch.
 */
const OLD_REMINDER_INDEX: AccountIndex = {
  name: 'ReminderIndex',
  partitionKey: REMINDER_SCHEDULE_INDEX.partitionKey,
  attributes: ['pushSubscriptions', 'reminderTime', 'reminderTimezone', 'snoozeRemindersUntil'],
}

/** The `reminderIndex` of an account with reminders on. Accounts with them off have none. */
export const REMINDERS_ON = 'on'

export function createFlockDriver(devMode = false) {
  return new DynamoDriver({
    tables: FLOCK_TABLES,
    accountDefaults: FLOCK_ACCOUNT_DEFAULTS,
    accountIndexes: [OLD_REMINDER_INDEX, REMINDER_SCHEDULE_INDEX],
  }).connect(undefined, devMode)
}
