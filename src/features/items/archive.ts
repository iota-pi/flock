import type { ItemId } from '@vault/shared'
import { getItemName, getItemTypeLabel, type Item } from 'src/state/items'
import { useAppStore } from 'src/state/store'
import { createLogger } from 'src/utils/logger'
import { mutateItem } from './mutations/itemMutations'

const log = createLogger('archive')

/** Changes nothing but `archived`, and only for items it would change. Returns those, as they were. */
function setArchived(itemIds: ItemId[], archived: boolean): Item[] {
  const { items } = useAppStore.getState()
  const changing = itemIds
    .map(id => items[id] as Item | undefined)
    .filter((item): item is Item => !!item && !item.deleted && !!item.archived !== archived)

  for (const item of changing) {
    mutateItem(item.id, { archived }).catch(log.error)
  }
  return changing
}

/** `undo` brings back only the items that this archived, and keeps any edits made to them since */
export function archiveItems(itemIds: ItemId[]): { archived: Item[], undo: () => void } {
  const archived = setArchived(itemIds, true)
  const archivedIds = archived.map(item => item.id)
  return { archived, undo: () => void setArchived(archivedIds, false) }
}

export function describeArchived(items: Item[]): string {
  if (items.length !== 1) return `${items.length} items archived`
  return `${getItemName(items[0]) || getItemTypeLabel(items[0].type)} archived`
}

/** Archives the items and offers to undo it in a snackbar */
export function archiveWithUndo(itemIds: ItemId[]): void {
  const { archived, undo } = archiveItems(itemIds)
  if (archived.length === 0) return

  useAppStore.getState().setMessage({
    message: describeArchived(archived),
    action: { label: 'Undo', onClick: undo },
  })
}
