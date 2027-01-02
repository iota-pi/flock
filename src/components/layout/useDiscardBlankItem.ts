import { useCallback, useEffect, useRef } from 'react'

import type { ItemId } from '@vault/shared'
import { deleteItems } from 'src/features/items/mutations/itemMutations'
import { isValid, type Item } from 'src/state/items'
import type { DrawerData } from 'src/state/slices/navigationSlice'
import { useAppStore } from 'src/state/store'
import { createLogger } from 'src/utils/logger'

const log = createLogger('useDiscardBlankItem')

function discardIfBlank(itemId: ItemId) {
  const items = useAppStore.getState().items as Record<ItemId, Item | undefined>
  const item = items[itemId]
  if (!item || item.deleted || isValid(item)) return

  // Adding the item to a group only edits the group
  const isInGroup = Object.values(items).some(other => (
    other?.type === 'group' && !other.deleted && other.members.includes(itemId)
  ))
  if (isInGroup) return

  deleteItems(itemId).catch(log.error)
}

/**
 * Deletes an item that was created for the drawer once the drawer leaves it with nothing filled in,
 * whether by closing, going back or opening another item. Call the returned function when an item is
 * edited, as an edited item is kept even without a name.
 *
 * The item's own `isNew` can't be used for this, as the first update from the worker clears it.
 */
export function useDiscardBlankItem(drawer: DrawerData | null): (itemId: ItemId) => void {
  const untouchedItemIdRef = useRef<ItemId | null>(null)

  const drawerItemId = drawer?.item ?? null
  const newlyCreated = drawer?.newlyCreated ?? false

  // By the time this runs, the form for the previous item has unmounted and committed any pending typing
  useEffect(
    () => {
      const untouchedItemId = untouchedItemIdRef.current
      if (untouchedItemId !== null && untouchedItemId !== drawerItemId) {
        untouchedItemIdRef.current = null
        discardIfBlank(untouchedItemId)
      }
      if (newlyCreated) {
        untouchedItemIdRef.current = drawerItemId
      }
    },
    [drawerItemId, newlyCreated],
  )

  return useCallback(
    (itemId: ItemId) => {
      if (untouchedItemIdRef.current === itemId) {
        untouchedItemIdRef.current = null
      }
    },
    [],
  )
}
