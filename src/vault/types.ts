import type { z } from 'zod'
import type { FlockAccountFieldsSchema, ReminderSchema, WebPushSubscriptionSchema } from '../shared/schemas/notifications'

export type WebPushSubscription = z.infer<typeof WebPushSubscriptionSchema>

export type Reminder = z.infer<typeof ReminderSchema>

/** Fields Flock stores on vault account records (see FlockAccountFieldsSchema) */
export type FlockAccountFields = z.infer<typeof FlockAccountFieldsSchema>
