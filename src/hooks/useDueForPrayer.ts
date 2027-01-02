import { useEffect, useMemo } from 'react'
import type { ItemId } from '@vault/shared'
import type { Item } from '../state/items'
import { useMetadata } from '../state/selectors'
import { useAppStore } from '../state/store'
import { useStableArray } from '../utils'
import { isPrayedForToday } from '../utils/prayer'
import { getDueForPrayer } from '../utils/prayerDates'

const NO_REASONS: ReadonlyMap<ItemId, string> = new Map()
const NO_IDS: ItemId[] = []

/**
 * The items that dates and follow-ups put on today's prayer list, and why. Moving a follow-up to
 * another day is a natural part of praying for someone, so an item that was due earlier today keeps
 * its place while it's in the prayer session or once it has been prayed for.
 */
export function useDueForPrayer(items: Item[], today: Date) {
  const [enabled] = useMetadata('prayForDates', true)
  const flow = useAppStore(state => state.current)
  const earlier = useAppStore(state => state.dueEarlier)
  const recordDue = useAppStore(state => state.recordDue)
  const day = today.getTime()

  const dueReasons = useMemo(
    () => (enabled ? getDueForPrayer(items, today) : NO_REASONS),
    [enabled, items, today],
  )

  useEffect(
    () => recordDue(day, [...dueReasons.keys()]),
    [day, dueReasons, recordDue],
  )

  const earlierIds = enabled && earlier?.day === day ? earlier.ids : NO_IDS
  const dueIds = useStableArray(useMemo(
    () => {
      const sessionIds = flow.type === 'active' ? flow.order : NO_IDS
      const itemsById = new Map(items.map(item => [item.id, item]))
      const kept = earlierIds.filter(id => {
        const item = itemsById.get(id)
        return item && !item.archived && !dueReasons.has(id)
          && (sessionIds.includes(id) || isPrayedForToday(item, today))
      })
      return [...dueReasons.keys(), ...kept]
    },
    [dueReasons, earlierIds, flow, items, today],
  ))

  return { dueIds, dueReasons }
}
