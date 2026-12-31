import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  SendMessageBatchCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'
import {
  DynamoDBDocumentClient,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb'
import {
  toZonedTime,
} from 'date-fns-tz'
import type { FlockAccountFields, Reminder } from '../types'
import { isAllowedPushEndpoint, MAX_PUSH_SUBSCRIPTIONS, RemindersSchema } from 'src/shared/schemas/notifications'
import { getConnectionParams } from '@vault/server/dynamo'
import { FLOCK_TABLES, REMINDER_SCHEDULE_INDEX, REMINDERS_ON } from '../flockDriver'
import { getReminders } from '../reminders'
import { getReminderTopic, type ReminderMessage } from './messages'

type ReminderAccount = { account: string } & Pick<
  FlockAccountFields,
  'pushSubscriptions' | 'reminders' | 'reminderTime' | 'reminderTimezone' | 'snoozeRemindersUntil'
>

const ddb = new DynamoDBClient(getConnectionParams())
const docClient = DynamoDBDocumentClient.from(ddb)
const sqs = new SQSClient({})

const utcToZonedTime = toZonedTime

/**
 * Whether the reminder fell due in the window ending now. Its day is the one it was scheduled on in
 * `timezone`, so just after midnight a reminder from late the evening before counts as that day's.
 */
export function isReminderDue(
  nowUtc: Date,
  { time, days }: Reminder,
  timezone: string,
  windowMinutes: number = parseInt(process.env.NOTIFIER_CRON_INTERVAL_MINUTES || '15', 10),
): boolean {
  try {
    const [targetHourStr, targetMinuteStr] = time.split(':')
    const targetHour = Number(targetHourStr)
    const targetMinute = Number(targetMinuteStr)

    if (Number.isNaN(targetHour) || Number.isNaN(targetMinute)) {
      return false
    }

    const targetMinutes = targetHour * 60 + targetMinute
    const zoned = utcToZonedTime(nowUtc, timezone)
    const localMinutesNow = zoned.getHours() * 60 + zoned.getMinutes()

    const diffMinutes = ((localMinutesNow - targetMinutes) % 1440 + 1440) % 1440
    if (!(diffMinutes < windowMinutes)) {
      return false
    }
    const crossedMidnight = localMinutesNow < targetMinutes
    return days.includes((zoned.getDay() + (crossedMidnight ? 6 : 0)) % 7)
  } catch {
    return false
  }
}

/** The date in `timezone` as YYYY-MM-DD */
export function getLocalDateString(nowUtc: Date, timezone: string) {
  const zoned = utcToZonedTime(nowUtc, timezone)
  const year = zoned.getFullYear()
  const month = String(zoned.getMonth() + 1).padStart(2, '0')
  const day = String(zoned.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function isReminderSnoozed(
  nowUtc: Date,
  timezone: string,
  snoozeRemindersUntil?: string | null,
): boolean {
  if (!snoozeRemindersUntil) {
    return false
  }
  try {
    return getLocalDateString(nowUtc, timezone) < snoozeRemindersUntil
  } catch {
    return false
  }
}

function toQueueEntries(payloads: ReminderMessage[], startIndex: number) {
  return payloads.map((payload, offset) => ({
    Id: String(startIndex + offset),
    MessageBody: JSON.stringify(payload),
  }))
}

/**
 * Reads the accounts with reminders on from their index, which holds only those accounts and only
 * the fields used here, so the cost doesn't grow with every account or with how much each stores
 */
async function getEnabledReminderAccounts() {
  const accounts: ReminderAccount[] = []
  let lastEvaluatedKey: Record<string, unknown> | undefined

  do {
    const response = await docClient.send(new QueryCommand({
      TableName: FLOCK_TABLES.accounts,
      IndexName: REMINDER_SCHEDULE_INDEX.name,
      ExclusiveStartKey: lastEvaluatedKey,
      KeyConditionExpression: '#index = :on',
      ExpressionAttributeNames: { '#index': REMINDER_SCHEDULE_INDEX.partitionKey },
      ExpressionAttributeValues: { ':on': REMINDERS_ON },
    }))

    if (response.Items) {
      accounts.push(...(response.Items as ReminderAccount[]))
    }

    lastEvaluatedKey = response.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (lastEvaluatedKey)

  return accounts
}

/**
 * The messages for an account's reminders due now: at most one per subscription, however many of its
 * reminders match. Throws if the account's stored data is malformed.
 */
function getDueMessages(account: ReminderAccount, nowUtc: Date, intervalMinutes: number): ReminderMessage[] {
  const timezone = account.reminderTimezone ?? 'UTC'
  if (account.reminders) {
    RemindersSchema.parse(account.reminders)
  }
  if (!getReminders(account).some(reminder => isReminderDue(nowUtc, reminder, timezone, intervalMinutes))) {
    return []
  }
  if (isReminderSnoozed(nowUtc, timezone, account.snoozeRemindersUntil)) {
    return []
  }

  // Shared by the day's reminders, so a later one replaces an earlier one that wasn't delivered
  const topic = getReminderTopic(getLocalDateString(nowUtc, timezone))
  // Endpoints stored before they were validated could point anywhere, or be too many
  return (account.pushSubscriptions ?? [])
    .filter(subscription => isAllowedPushEndpoint(subscription.endpoint))
    .slice(-MAX_PUSH_SUBSCRIPTIONS)
    .map(subscription => ({ accountId: account.account, subscription, topic }))
}

export const handler = async () => {
  const queueUrl = process.env.PUSH_NOTIFICATIONS_QUEUE_URL
  if (!queueUrl) {
    throw new Error('Missing PUSH_NOTIFICATIONS_QUEUE_URL')
  }

  const intervalMinutes = parseInt(process.env.NOTIFIER_CRON_INTERVAL_MINUTES || '15', 10)
  const nowUtc = new Date()
  const accounts = await getEnabledReminderAccounts()

  const payloads: ReminderMessage[] = accounts.flatMap(account => {
    try {
      return getDueMessages(account, nowUtc, intervalMinutes)
    } catch (error) {
      // One bad record mustn't stop everyone else's reminders
      console.error('Skipped an account whose stored reminder data is malformed', error)
      return []
    }
  })

  for (let i = 0; i < payloads.length; i += 10) {
    const batch = payloads.slice(i, i + 10)
    if (batch.length === 0) {
      continue
    }

    const response = await sqs.send(new SendMessageBatchCommand({
      QueueUrl: queueUrl,
      Entries: toQueueEntries(batch, i),
    }))

    if ((response.Failed?.length ?? 0) > 0) {
      const details = response.Failed?.map(entry => `${entry.Id}:${entry.Message}`).join(', ')
      throw new Error(`Failed to enqueue reminder batch: ${details}`)
    }
  }
}