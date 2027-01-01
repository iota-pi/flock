import { type MouseEvent, useCallback, useState } from 'react'
import { addDays } from 'date-fns'
import { DateCalendar } from '@mui/x-date-pickers/DateCalendar'
import Button from '@mui/material/Button'
import Menu from '@mui/material/Menu'
import MenuItem from '@mui/material/MenuItem'
import Popover from '@mui/material/Popover'

import type { Note } from '../shared/schemas/items'
import { useToday } from '../hooks/useToday'
import {
  formatFollowUpDate,
  fromFollowUpDate,
  getDaysLate,
  hasFollowUp,
  setFollowUpDate,
  toFollowUpDate,
  toggleFollowUpDone,
} from '../utils/followUps'
import { FollowUpIcon } from './Icons'
import DateLocalization from './ui/DateLocalization'


interface Props {
  note: Note,
  onChange: (note: Note) => void,
}

function getLabel(note: Note, today: Date): string {
  if (!hasFollowUp(note)) return 'Follow up'
  if (note.followUpDone !== undefined) return 'Followed up'
  return `Follow up: ${formatFollowUpDate(note.followUpDate, today)}`
}

/** Shows when to follow a note up, with a menu to set, change or clear it */
function FollowUpControl({ note, onChange }: Props) {
  const today = useToday()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState<'menu' | 'calendar' | null>(null)

  const handleOpen = useCallback((event: MouseEvent<HTMLElement>) => {
    setAnchor(event.currentTarget)
    setOpen('menu')
  }, [])
  const handleClose = useCallback(() => setOpen(null), [])

  const handleSetDate = (date: Date | undefined) => {
    onChange(setFollowUpDate(note, date && toFollowUpDate(date)))
    setOpen(null)
  }
  const handleToggleDone = () => {
    onChange(toggleFollowUpDone(note))
    setOpen(null)
  }

  const isSet = hasFollowUp(note)
  const isDone = isSet && note.followUpDone !== undefined
  const isLate = isSet && getDaysLate(note, today) > 0

  return (
    <>
      <Button
        aria-haspopup="menu"
        color={isLate ? 'warning' : isSet && !isDone ? 'primary' : 'inherit'}
        data-cy="follow-up-button"
        onClick={handleOpen}
        size="small"
        startIcon={<FollowUpIcon />}
        sx={theme => ({
          ...theme.typography.caption,
          color: isSet && !isDone ? undefined : 'text.secondary',
          minWidth: 0,
          px: 0.5,
          py: 0,
          textTransform: 'none',
        })}
      >
        {getLabel(note, today)}
      </Button>

      <Menu anchorEl={anchor} onClose={handleClose} open={open === 'menu'}>
        {isSet && (
          <MenuItem onClick={handleToggleDone}>{isDone ? 'Mark as not done' : 'Mark as done'}</MenuItem>
        )}
        <MenuItem onClick={() => handleSetDate(addDays(today, 1))}>Tomorrow</MenuItem>
        <MenuItem onClick={() => handleSetDate(addDays(today, 7))}>In a week</MenuItem>
        <MenuItem onClick={() => setOpen('calendar')}>Pick a date…</MenuItem>
        {isSet && (
          <MenuItem onClick={() => handleSetDate(undefined)}>Remove follow-up</MenuItem>
        )}
      </Menu>

      <Popover
        anchorEl={anchor}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        onClose={handleClose}
        open={open === 'calendar'}
      >
        <DateLocalization>
          <DateCalendar
            disablePast
            onChange={(date, selectionState) => {
              // Choosing a year or month also reports a date
              if (date && selectionState === 'finish') handleSetDate(date)
            }}
            value={isSet ? fromFollowUpDate(note.followUpDate) : null}
          />
        </DateLocalization>
      </Popover>
    </>
  )
}

export default FollowUpControl
