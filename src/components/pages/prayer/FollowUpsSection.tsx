import { useCallback, useMemo, useState } from 'react'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Checkbox from '@mui/material/Checkbox'
import Collapse from '@mui/material/Collapse'
import Divider from '@mui/material/Divider'
import List from '@mui/material/List'
import ListItem from '@mui/material/ListItem'
import ListItemButton from '@mui/material/ListItemButton'
import ListItemText from '@mui/material/ListItemText'
import Typography from '@mui/material/Typography'

import type { ItemId } from '@vault/shared'
import { mutateItem } from 'src/features/items/mutations/itemMutations'
import { useToday } from 'src/hooks/useToday'
import { getItemName, type Item } from 'src/state/items'
import { useVisibleItems } from 'src/state/selectors'
import { useAppStore } from 'src/state/store'
import {
  type FollowUp,
  formatFollowUpDate,
  getDaysLate,
  getFollowUps,
  toggleFollowUpDone,
} from 'src/utils/followUps'
import { CollapseIcon, ExpandIcon } from '../../Icons'


/** How many follow-ups still to do are shown before "Show all" */
const MAX_SHOWN = 3

/** The follow-ups up to the first few still to do, so that marking one done brings up the next */
function getFirstFollowUps(followUps: FollowUp[]): FollowUp[] {
  const toDo = followUps.filter(({ note }) => note.followUpDone === undefined)
  return toDo.length > MAX_SHOWN
    ? followUps.slice(0, followUps.indexOf(toDo[MAX_SHOWN]))
    : followUps
}

function toggleDone(itemId: ItemId, noteId: string) {
  // The latest notes, as the whole list is saved
  const item = useAppStore.getState().items[itemId] as Item | undefined
  if (!item) return
  void mutateItem(itemId, {
    notes: item.notes.map(note => note.id === noteId ? toggleFollowUpDone(note) : note),
  })
}

function FollowUpRow({ followUp: { item, note }, today }: { followUp: FollowUp, today: Date }) {
  const setDrawer = useAppStore(state => state.setDrawer)

  const handleClick = useCallback(
    () => setDrawer({
      item: item.id,
      fromPrayerPage: true,
      alwaysTemporary: true,
      disableRouting: true,
      open: true,
    }),
    [item.id, setDrawer],
  )

  const done = note.followUpDone !== undefined
  const daysLate = getDaysLate(note, today)
  const text = note.text.trim().split('\n')[0] || 'Follow up'
  const date = formatFollowUpDate(note.followUpDate, today)

  return (
    <ListItem
      data-cy="follow-up"
      disablePadding
      secondaryAction={
        <Checkbox
          checked={done}
          edge="end"
          onChange={() => toggleDone(item.id, note.id)}
          slotProps={{ input: { 'aria-label': `Followed up: ${getItemName(item)}, ${text}` } }}
        />
      }
    >
      <ListItemButton dense onClick={handleClick} sx={{ opacity: done ? 0.65 : undefined }}>
        <ListItemText
          primary={getItemName(item)}
          secondary={text}
          slotProps={{ primary: { noWrap: true }, secondary: { noWrap: true } }}
        />
        <Typography
          sx={{ color: daysLate > 0 ? 'warning.main' : 'text.secondary', flexShrink: 0, ml: 2 }}
          variant="body2"
        >
          {daysLate > 1 ? `${date} · ${daysLate} days late` : date}
        </Typography>
      </ListItemButton>
    </ListItem>
  )
}

interface Props {
  /** Take up to half the height rather than a third, for when prayer no longer needs the room */
  roomy?: boolean,
}

/** Notes to follow up on: those due by today, with the next week's folded away. Nothing if there are none. */
function FollowUpsSection({ roomy = false }: Props) {
  const items = useVisibleItems()
  const today = useToday()
  const [showAllDue, setShowAllDue] = useState(false)
  const [showUpcoming, setShowUpcoming] = useState(false)

  const { due, upcoming } = useMemo(() => getFollowUps(items, today), [items, today])
  if (due.length === 0 && upcoming.length === 0) {
    return null
  }

  const shownDue = showAllDue ? due : getFirstFollowUps(due)
  const renderRow = (followUp: FollowUp) => (
    <FollowUpRow
      followUp={followUp}
      key={`${followUp.item.id}-${followUp.note.id}`}
      today={today}
    />
  )

  return (
    <>
      <Divider />
      <Box
        aria-label="Follow-ups"
        component="section"
        data-cy="follow-ups"
        sx={{
          flexShrink: 0,
          maxHeight: roomy ? '50%' : '33%',
          overflowY: 'auto',
          py: 1,
          transition: theme => theme.transitions.create('max-height'),
        }}
      >
        <Typography color="textSecondary" component="h2" sx={{ px: 2 }} variant="subtitle2">
          Follow up
        </Typography>

        {due.length > 0 && (
          <List disablePadding>
            {shownDue.map(renderRow)}
          </List>
        )}
        {shownDue.length < due.length && (
          <Button onClick={() => setShowAllDue(true)} size="small" sx={{ ml: 1 }}>
            {`Show all (${due.length})`}
          </Button>
        )}

        {upcoming.length > 0 && (
          <>
            <Button
              aria-expanded={showUpcoming}
              color="inherit"
              onClick={() => setShowUpcoming(show => !show)}
              size="small"
              startIcon={showUpcoming ? <CollapseIcon /> : <ExpandIcon />}
              sx={{ color: 'text.secondary', ml: 1, textTransform: 'none' }}
            >
              {`Coming up (${upcoming.length})`}
            </Button>
            <Collapse in={showUpcoming} unmountOnExit>
              <List disablePadding>
                {upcoming.map(renderRow)}
              </List>
            </Collapse>
          </>
        )}
      </Box>
    </>
  )
}

export default FollowUpsSection
