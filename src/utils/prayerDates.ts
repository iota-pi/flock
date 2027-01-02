import type { ItemId } from '@vault/shared'
import type { Item } from '../state/items'
import { fromFollowUpDate, getFirstLine, getFollowUps } from './followUps'
import { describeOccasion, formatOccurrence, getOccurrences } from './occasions'

/**
 * The people and topics to pray for because of an occasion or a follow-up, in order, with a short
 * reason for each. Each date asks once: an item prayed for on or after the date isn't due on later
 * days. Prayers from today are ignored, so that the day's list doesn't change as it's worked through.
 * Groups are left out, as the prayer list only holds their members.
 */
export function getDueForPrayer(items: Item[], today: Date): Map<ItemId, string> {
  const candidates = items.filter(item => item.type !== 'group')
  const isWaiting = (item: Item, date: Date) => (
    !item.prayedFor.some(time => time >= date.getTime() && time < today.getTime())
  )

  const due = new Map<ItemId, string>()
  const add = (item: Item, date: Date, reason: string) => {
    if (!due.has(item.id) && isWaiting(item, date)) {
      due.set(item.id, reason)
    }
  }

  for (const occurrence of getOccurrences(candidates, today).current) {
    // Only ever "Today", "Yesterday" or "2 days ago"
    const when = formatOccurrence(occurrence, today).toLowerCase()
    add(occurrence.item, occurrence.date, `${describeOccasion(occurrence, today)} · ${when}`)
  }
  for (const { item, note } of getFollowUps(candidates, today).due) {
    const text = getFirstLine(note)
    add(item, fromFollowUpDate(note.followUpDate), text ? `Follow up: ${text}` : 'Follow up')
  }
  return due
}
