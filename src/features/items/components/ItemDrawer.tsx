import {
  Suspense,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react'
import { lazy } from 'src/utils/lazy'
import CircularProgress from '@mui/material/CircularProgress'
import ListItemIcon from '@mui/material/ListItemIcon'
import ListItemText from '@mui/material/ListItemText'
import MenuItem from '@mui/material/MenuItem'
import Typography from '@mui/material/Typography'

import {
  getItemName,
  getItemTypeLabel,
  isValid,
  type Item,
} from 'src/state/items'
import { useItem } from 'src/state/selectors'
import BaseDrawer, { type BaseDrawerProps } from 'src/components/drawers/BaseDrawer'
import ConfirmationDialog from 'src/components/dialogs/ConfirmationDialog'
import InlineText from 'src/components/ui/InlineText'
import {
  DeleteIcon,
  getIcon,
  getIconType,
} from 'src/components/Icons'
import { convertItemType, deleteItems, mutateItem } from '../mutations/itemMutations'
import ItemViewTopBar from './ItemViewTopBar'
import { ArchiveMenuItem, MarkPrayedMenuItem } from './ItemMenuItems'
import { ITEM_TYPES } from 'src/shared/schemas/items'
import type { ItemId } from '@vault/shared'
import type { ItemType } from 'src/shared/itemTypes'
import { useAppStore } from 'src/state/store'
import { createLogger } from 'src/utils/logger'

const log = createLogger('ItemDrawer')


const ItemFormContent = lazy(() => import('./ItemFormContent'))


interface Props extends BaseDrawerProps {
  fromPrayerPage?: boolean,
  itemId: ItemId | null,
  /**
   * The item was created for this drawer, so closing it without filling anything in discards the item.
   * The item's own `isNew` can't tell us this, as the first update from the worker clears it.
   */
  newlyCreated?: boolean,
  /** Archives the item and closes the drawer */
  onArchive: (itemId: ItemId) => void,
}


function ItemDrawer({
  alwaysTemporary,
  fromPrayerPage = false,
  itemId,
  newlyCreated = false,
  onArchive,
  onBack,
  onClose,
  open,
}: Props) {
  const resolvedItem = useItem(itemId ?? '' as ItemId) ?? null
  const setMessage = useAppStore(state => state.setMessage)
  const [showConfirmDelete, setShowConfirmDelete] = useState(false)
  // A ref, so that closing sees an edit committed in the same event
  const editedItemIdRef = useRef<ItemId | null>(null)

  const handleChange = useCallback(
    (data: Partial<Item> | ((prev: Item) => Item)) => {
      if (!itemId || !resolvedItem) return

      editedItemIdRef.current = itemId
      const changes = typeof data === 'function' ? data(resolvedItem) : data

      mutateItem(itemId, changes).catch(log.error)
    },
    [itemId, resolvedItem],
  )

  const isNew = resolvedItem?.isNew ?? false

  const cleanupAndClose = useCallback(
    () => {
      if (itemId !== null && newlyCreated) {
        // Closing with the keyboard leaves the field focused, with its last second of typing uncommitted
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }

        const latestItem = useAppStore.getState().items[itemId] as Item | undefined
        // Keep anything the user edited, even without a name, as it may hold notes or other details
        if (editedItemIdRef.current !== itemId && latestItem && !isValid(latestItem)) {
          deleteItems(itemId).catch(log.error)
        }
      }

      onClose()
    },
    [itemId, newlyCreated, onClose],
  )

  const handleDelete = useCallback(
    () => {
      if (itemId !== null) {
        deleteItems(itemId).catch(log.error)
      }
      setShowConfirmDelete(false)
      onClose()
    },
    [itemId, onClose],
  )

  const handleConvertType = useCallback(
    async (targetType: ItemType) => {
      if (!itemId || !resolvedItem) return

      try {
        editedItemIdRef.current = itemId
        await convertItemType(itemId, targetType)
      } catch (error) {
        setMessage({
          message: 'Failed to convert item type: ' + (error as Error).message,
          severity: 'error',
        })
      }
    },
    [itemId, resolvedItem, setMessage],
  )

  const changeTypeMenuItems = useMemo(
    () => ITEM_TYPES.filter(t => t !== resolvedItem?.type).map(itemType => (
      <MenuItem
        data-cy="change-type"
        key={itemType}
        onClick={() => {
          void handleConvertType(itemType)
        }}
      >
        <ListItemIcon>
          {getIcon(itemType)}
        </ListItemIcon>
        <ListItemText>Convert to {getItemTypeLabel(itemType)}</ListItemText>
      </MenuItem>
    )),
    [handleConvertType, resolvedItem?.type],
  )

  const deleteMenuItem = useMemo(
    () => (
      <MenuItem
        data-cy="delete"
        key="delete"
        disabled={isNew}
        onClick={() => {
          setShowConfirmDelete(true)
        }}
      >
        <ListItemIcon>
          <DeleteIcon />
        </ListItemIcon>
        <ListItemText>Delete</ListItemText>
      </MenuItem>
    ),
    [isNew],
  )

  const headerActions = useMemo(
    () => resolvedItem ? (
      <ItemViewTopBar
        compact
        item={resolvedItem}
        menuButtonDataCy="item-menu-button"
        menuItems={[
          <MarkPrayedMenuItem key="mark-prayed" item={resolvedItem} onChange={handleChange} />,
          ...(!fromPrayerPage ? changeTypeMenuItems : []),
          <ArchiveMenuItem
            key="archive"
            item={resolvedItem}
            onArchive={() => onArchive(resolvedItem.id)}
            onUnarchive={() => handleChange({ archived: false })}
          />,
          deleteMenuItem,
        ]}
        showEditButton={false}
      />
    ) : undefined,
    [changeTypeMenuItems, deleteMenuItem, fromPrayerPage, handleChange, onArchive, resolvedItem],
  )

  return (
    <BaseDrawer
      ActionProps={{
        canSave: resolvedItem ? isValid(resolvedItem) : false,
        onSave: cleanupAndClose,
      }}
      alwaysTemporary={alwaysTemporary}
      headerActions={headerActions}
      itemKey={itemId ?? undefined}
      label={resolvedItem ? `${getItemTypeLabel(resolvedItem.type)} details` : 'Item details'}
      onBack={onBack}
      onClose={cleanupAndClose}
      open={open}
      typeIcon={resolvedItem ? getIconType(resolvedItem.type) : undefined}
    >
      <Suspense
        fallback={<CircularProgress size={24} sx={{ mt: 2 }} />}
      >
        {resolvedItem && (
          <ItemFormContent
            key={itemId}
            focusEmptyName
            handleChange={handleChange}
            item={resolvedItem}
            fromPrayerPage={fromPrayerPage}
          />
        )}
      </Suspense>

      {resolvedItem && (
        <ConfirmationDialog
          open={showConfirmDelete}
          onConfirm={handleDelete}
          onCancel={() => setShowConfirmDelete(false)}
        >
          <Typography>
            Are you sure you want to delete
            {' '}
            <InlineText>
              {getItemName(resolvedItem)}
            </InlineText>
            ?
          </Typography>

          <Typography>
            This action cannot be undone.
          </Typography>
        </ConfirmationDialog>
      )}
    </BaseDrawer>
  )
}

export default ItemDrawer
