import type { Item } from 'src/state/items'
import type { ActiveFlow } from 'src/state/slices/prayerFlowSlice'

type PrayerSession = {
  items: Item[]
  /** Where the active item is in `items`, or where the next one is if it has left the schedule */
  activeIndex: number
}

/**
 * The items to step through while praying. They keep the session's order when the schedule reorders,
 * with items that are new to the visible schedule at the end. The active item stays even if it's no
 * longer in the visible part of the schedule, but not if it leaves the schedule altogether.
 */
export function getPrayerSession(
  { itemId, order }: ActiveFlow,
  schedule: Item[],
  visibleSchedule: Item[],
): PrayerSession {
  const available = new Map(visibleSchedule.map(item => [item.id, item]))
  const activeItem = schedule.find(item => item.id === itemId)
  if (activeItem) {
    available.set(itemId, activeItem)
  }

  const ordered = order.filter(id => available.has(id))
  const inOrder = new Set(ordered)
  const items = [
    ...ordered.map(id => available.get(id)!),
    ...visibleSchedule.filter(item => !inOrder.has(item.id)),
  ]
  const activeIndex = order
    .slice(0, order.indexOf(itemId))
    .filter(id => available.has(id))
    .length

  return { items, activeIndex }
}
