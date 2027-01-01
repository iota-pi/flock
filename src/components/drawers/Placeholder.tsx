import { useEffect, useMemo, useRef } from 'react'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Typography from '@mui/material/Typography'

import BaseDrawer, { type BaseDrawerProps } from './BaseDrawer'
import { ArchiveIcon } from '../Icons'
import LargeIcon from '../ui/LargeIcon'
import { usePage } from '../pages'
import type { PublicPageId, ProtectedPageId } from '../pages/types'
import InlineText from '../ui/InlineText'
import { describeArchived } from 'src/features/items/archive'
import type { Item } from 'src/state/items'


const pagesWithAddButton: ProtectedPageId[] = [
  'groups',
  'people',
  'topics',
]

const itemNameMap: Record<Exclude<ProtectedPageId, PublicPageId>, string> = {
  groups: 'group',
  people: 'person',
  prayer: 'item',
  settings: 'item',
  topics: 'topic',
}
const addNameMap: Record<Exclude<ProtectedPageId, PublicPageId>, string> = {
  groups: 'group',
  people: 'person',
  prayer: 'prayer point',
  settings: 'item',
  topics: 'topic',
}

function ArchivedNotice({ item, onUndo }: { item: Item, onUndo: () => void }) {
  const messageRef = useRef<HTMLElement>(null)

  // The drawer that had focus has gone. Focusing the message reads it out, and puts Undo next.
  useEffect(() => messageRef.current?.focus(), [])

  return (
    <Box
      data-cy="archived-notice"
      sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, mb: 4, maxWidth: '100%' }}
    >
      <LargeIcon icon={ArchiveIcon} />

      <Typography
        ref={messageRef}
        align="center"
        sx={{ outline: 'none', overflowWrap: 'anywhere' }}
        tabIndex={-1}
        variant="h5"
      >
        {describeArchived([item])}
      </Typography>

      <Button data-cy="undo-archive" onClick={onUndo} variant="outlined">
        Undo
      </Button>
    </Box>
  )
}

interface Props extends BaseDrawerProps {
  /** An item that was just archived, to offer to bring back */
  archivedItem?: Item,
  onUndoArchive: () => void,
}

function PlaceholderDrawer({
  alwaysTemporary,
  archivedItem,
  onClose,
  onUndoArchive,
  open,
}: Props) {
  const page = usePage()

  const canAdd = page ? pagesWithAddButton.includes(page.id) : false
  const itemName = (page ? itemNameMap[page.id] : undefined) || 'item'
  const addName = (page ? addNameMap[page.id] : undefined) || 'item'
  const aOrAn = 'aeiou'.includes(itemName.charAt(0).toLowerCase()) ? 'an' : 'a'

  const styles = useMemo(
    () => ({ opacity: archivedItem ? 1 : 0.75 }),
    [archivedItem],
  )

  return (
    <BaseDrawer
      alwaysTemporary={alwaysTemporary}
      hideTypeIcon
      onClose={onClose}
      open={open}
    >
      <Box
        sx={[{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          flexGrow: 1
        }, ...(Array.isArray(styles) ? styles : [styles])]}>
        {archivedItem ? (
          <ArchivedNotice key={archivedItem.id} item={archivedItem} onUndo={onUndoArchive} />
        ) : page && (
          <LargeIcon icon={page.icon} />
        )}

        <Typography variant={archivedItem ? 'body1' : 'h5'} color="textSecondary" align="center">
          Select {aOrAn} {itemName} from the list<br />
          {canAdd ? (
            <span>
              or click the
              {' '}
              <InlineText
                sx={{ fontSize: 'inherit' }}
              >
                +
              </InlineText>
              {' '}
              to add a new {addName}
            </span>
          ) : (
            <span>
              to view details
            </span>
          )}
        </Typography>
      </Box>
    </BaseDrawer>
  )
}

export default PlaceholderDrawer
