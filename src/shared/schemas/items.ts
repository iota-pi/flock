import { z } from 'zod'
import { ItemIdSchema } from '@vault/shared'
import { ITEM_LIMITS } from '../constants/limits'

export const ITEM_TYPES = ['person', 'group', 'topic'] as const
export const ERROR_ITEM_TYPE = 'error'

const FREQUENCY_VALUES = [
  'daily',
  'biweekly',
  'weekly',
  'fortnightly',
  'monthly',
  'quarterly',
  'annually',
  'none',
] as const

export const frequencySchema = z.union([
  z.number(),
  z.enum(FREQUENCY_VALUES),
]).catch('none')

const noteSchema = z.looseObject({
  id: z.string(),
  text: z.string().max(ITEM_LIMITS.NOTE_MAX),
  archived: z.boolean(),
  time: z.number().int().positive(),
  // One invalid note empties the whole list (see `notes` below), so a bad follow-up is dropped instead
  /** The calendar day to follow the note up on, as YYYY-MM-DD */
  followUpDate: z.iso.date().optional().catch(undefined),
  /** When the follow-up was marked done */
  followUpDone: z.number().int().positive().optional().catch(undefined),
})

const baseItemSchema = z.looseObject({
  archived: z.boolean(),
  created: z.number().int().positive(),
  deleted: z.boolean().optional(),
  description: z.string().max(ITEM_LIMITS.DESCRIPTION_MAX),
  id: ItemIdSchema,
  isNew: z.literal(true).optional(),
  name: z.string().max(ITEM_LIMITS.NAME_MAX),
  notes: z.array(noteSchema).catch([]),
  prayedFor: z.array(z.number()).catch([]),
  prayerFrequency: frequencySchema,
  type: z.enum(ITEM_TYPES),
})

export const personItemSchema = baseItemSchema.extend({
  memberPrayerFrequency: z.undefined().optional(),
  members: z.undefined().optional(),
  type: z.literal('person'),
})

const groupItemSchema = baseItemSchema.extend({
  memberPrayerFrequency: frequencySchema,
  memberPrayerTarget: z.enum(['one', 'all']),
  members: z.array(ItemIdSchema),
  type: z.literal('group'),
})

const topicItemSchema = baseItemSchema.extend({
  memberPrayerFrequency: z.undefined().optional(),
  members: z.undefined().optional(),
  type: z.literal('topic'),
})

export const errorItemSchema = baseItemSchema.omit({ type: true }).extend({
  errorMessage: z.string().optional(),
  memberPrayerFrequency: z.undefined().optional(),
  members: z.undefined().optional(),
  originalType: z.enum(ITEM_TYPES).optional(),
  rawSnapshot: z.record(z.string(), z.unknown()).optional(),
  type: z.literal(ERROR_ITEM_TYPE)
})


export const standardItemSchema = z.discriminatedUnion('type', [
  personItemSchema,
  groupItemSchema,
  topicItemSchema,
])

export type Note = z.infer<typeof noteSchema>
export type BaseItem = z.infer<typeof baseItemSchema>
export type PersonItem = z.infer<typeof personItemSchema>
export type GroupItem = z.infer<typeof groupItemSchema>
export type TopicItem = z.infer<typeof topicItemSchema>
export type StandardItem = z.infer<typeof standardItemSchema>
export type ErrorItem = z.infer<typeof errorItemSchema>

export const GroupLookupDataSchema = z.object({
  groupNames: z.array(z.string()),
  groupIds: z.array(ItemIdSchema),
})

