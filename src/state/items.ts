import { z } from 'zod'

import { generateItemId, type ItemId } from '@vault/shared'
import type { ItemType } from '../shared/itemTypes'
import {
  standardItemSchema,
  type StandardItem,
  type BaseItem,
  type ErrorItem,
  type GroupItem,
  type PersonItem,
  type TopicItem,
  ITEM_TYPES,
  ERROR_ITEM_TYPE,
} from '../shared/schemas/items'


export type Item = StandardItem | ErrorItem

/** The order lists show item types in */
export const ITEM_TYPE_ORDER: readonly Item['type'][] = [...ITEM_TYPES, ERROR_ITEM_TYPE]

export function compareItemTypes(a: Item['type'], b: Item['type']) {
  return ITEM_TYPE_ORDER.indexOf(a) - ITEM_TYPE_ORDER.indexOf(b)
}

export function isItem(item: Item): item is StandardItem {
  return (ITEM_TYPES as readonly string[]).includes(item.type)
}

function getBlankBaseItem(id?: ItemId): BaseItem {
  return {
    archived: false,
    created: new Date().getTime(),
    description: '',
    id: id || generateItemId(),
    name: '',
    notes: [],
    // Present from the start, as two devices each adding the list to an item would keep only one of them
    occasions: [],
    prayedFor: [],
    prayerFrequency: 'none',
    type: 'person',
  }
}

export function getBlankPerson(id?: ItemId, isNew = true): PersonItem {
  return {
    ...getBlankBaseItem(id),
    isNew: isNew || undefined,
    type: 'person',
  }
}

export function getBlankGroup(id?: ItemId, isNew = true): GroupItem {
  return {
    ...getBlankBaseItem(id),
    isNew: isNew || undefined,
    members: [],
    memberPrayerFrequency: 'none',
    memberPrayerTarget: 'one',
    type: 'group',
  }
}

function getBlankTopic(id?: ItemId, isNew = true): TopicItem {
  return {
    ...getBlankBaseItem(id),
    isNew: isNew || undefined,
    type: 'topic',
  }
}

export function getBlankItem(itemType: ItemType, isNew?: boolean): StandardItem {
  if (itemType === 'person') {
    return getBlankPerson(undefined, isNew)
  }
  if (itemType === 'group') {
    return getBlankGroup(undefined, isNew)
  }
  if (itemType === 'topic') {
    return getBlankTopic(undefined, isNew)
  }
  throw new Error('Unknown item type')
}

export function getItemTypeLabel(itemType: Item['type'], plural?: boolean): string {
  if (itemType === 'person') {
    return plural ? 'People' : 'Person'
  }
  if (itemType === 'group') {
    return plural ? 'Groups' : 'Group'
  }
  if (itemType === 'topic') {
    return plural ? 'Topics' : 'Topic'
  }
  if (itemType === ERROR_ITEM_TYPE) {
    return plural ? 'Corrupted Items' : 'Corrupted Item'
  }
  return plural ? 'Items' : 'Item'
}

export function getItemName(
  item?: Partial<Item> & Pick<Item, 'type'>,
): string {
  if (item === undefined) return ''
  const name = item.name
  return (name || '').trim()
}

function compareNames(a: BaseItem, b: BaseItem) {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
}

export function compareIds(a: Item, b: Item) {
  const aId = a.id
  const bId = b.id
  return +(aId > bId) - +(aId < bId)
}

export function compareItems(a: Item, b: Item) {
  if (a.archived !== b.archived) {
    return +(a.archived) - +(b.archived)
  } else if (a.type !== b.type) {
    return compareItemTypes(a.type, b.type)
  }
  return compareNames(a as BaseItem, b as BaseItem) || compareIds(a, b)
}

export function filterArchived<T extends Item>(items: T[]): T[] {
  return items.filter(item => item.archived !== true)
}

export function convertItem<T extends Item, S extends StandardItem>(item: T, newType: S['type']): S {
  if (item.type === newType) {
    return item as StandardItem as S
  }

  const newBase = getBlankItem(newType, false)

  let newItem: S
  if (newType === 'group') {
    newItem = {
      ...newBase,
      ...item,
      members: [],
      memberPrayerFrequency: 'none',
      memberPrayerTarget: 'one',
      type: newType,
    } as GroupItem as S
  } else {
    newItem = {
      ...newBase,
      ...item,
      members: undefined,
      memberPrayerFrequency: undefined,
      memberPrayerTarget: undefined,
      type: newType,
    } as PersonItem | TopicItem as S
  }

  const parsing = standardItemSchema.safeParse(newItem)
  if (!parsing.success) {
    const readable = z.prettifyError(parsing.error).replace(/\n+/g, '; ')
    throw new Error(`Failed to convert item to type "${newType}": ${readable}`)
  }

  return newItem
}

export function isValid<T extends Item>(item: T) {
  if (item.type === ERROR_ITEM_TYPE) {
    return false
  }

  return !!getItemName(item).trim()
}
