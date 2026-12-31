import { useCallback, useMemo, useState } from 'react'
import { useAutoAnimate } from '@formkit/auto-animate/react'
import { DateCalendar } from '@mui/x-date-pickers/DateCalendar'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Collapse from '@mui/material/Collapse'
import IconButton from '@mui/material/IconButton'
import List from '@mui/material/List'
import ListItem from '@mui/material/ListItem'
import Popover from '@mui/material/Popover'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'

import {
  AddIcon,
  ArchiveIcon,
  CollapseIcon,
  DeleteIcon,
  ExpandIcon,
  NotesIcon,
  UnarchiveIcon,
} from './Icons'
import FollowUpControl from './FollowUpControl'
import DelayedRender from './ui/DelayedRender'
import DateLocalization from './ui/DateLocalization'
import type { Note } from '../shared/schemas/items'
import { ITEM_LIMITS } from '../shared/constants/limits'
import { formatDate, generateNoteId } from '../utils'
import DebouncedTextField from './ui/DebouncedTextField'


interface Props {
  notes: Note[],
  onChange: (notes: Note[]) => void,
}

function NoteItem({
  note,
  onUpdate,
  onUpdateDate,
  onUpdateFollowUp,
  onArchive,
  onDelete,
}: {
  note: Note
  onUpdate?: (id: string, text: string) => void
  onUpdateDate?: (id: string, date: number) => void
  onUpdateFollowUp?: (note: Note) => void
  onArchive: (id: string, archived: boolean) => void
  onDelete: (id: string) => void
}) {
  const [datePickerAnchor, setDatePickerAnchor] = useState<HTMLElement | null>(null)
  const [displayText, setDisplayText] = useState(note.text)

  const handleCommitText = useCallback(
    (nextText: string) => {
      onUpdate?.(note.id, nextText)
    },
    [note.id, onUpdate],
  )

  const noteTooLong = displayText.length > ITEM_LIMITS.NOTE_MAX
  const noteWarning = displayText.length >= ITEM_LIMITS.NOTE_WARN && !noteTooLong
  const noteHelperText = noteTooLong
    ? `Note must be ${ITEM_LIMITS.NOTE_MAX} characters or less (${displayText.length}/${ITEM_LIMITS.NOTE_MAX})`
    : noteWarning
      ? `${displayText.length}/${ITEM_LIMITS.NOTE_MAX} characters (approaching limit)`
      : undefined

  return (
    <ListItem disableGutters sx={{ alignItems: 'center' }}>
      <DebouncedTextField
        debounceMs={1000}
        error={noteTooLong}
        helperText={noteHelperText}
        fullWidth
        multiline
        minRows={note.archived ? undefined : 2}
        onCommit={handleCommitText}
        onValueChange={setDisplayText}
        value={note.text}
        disabled={note.archived}
        variant={note.archived ? 'filled' : 'outlined'}
        size="small"
        placeholder={note.archived ? undefined : "Write a note..."}
        hiddenLabel={note.archived}
        slotProps={{
          formHelperText: {
            sx: { color: noteWarning ? 'warning.main' : undefined },
          },
          input: {
            startAdornment: onUpdateFollowUp && (
              <Box sx={{ position: 'absolute', bottom: 2, left: 8 }}>
                <FollowUpControl note={note} onChange={onUpdateFollowUp} />
              </Box>
            ),
            endAdornment: (
              <Box sx={{ position: 'absolute', bottom: 2, right: 8 }}>
                <Typography
                  variant="caption"
                  color="textSecondary"
                  sx={{ cursor: note.archived ? 'default' : 'pointer' }}
                  onClick={e => !note.archived && setDatePickerAnchor(e.currentTarget)}
                >
                  {formatDate(new Date(note.time))}
                </Typography>
                <Popover
                  open={Boolean(datePickerAnchor)}
                  anchorEl={datePickerAnchor}
                  onClose={() => setDatePickerAnchor(null)}
                  anchorOrigin={{
                    vertical: 'bottom',
                    horizontal: 'right',
                  }}
                  transformOrigin={{
                    vertical: 'top',
                    horizontal: 'right',
                  }}
                >
                  <DelayedRender delayMs={datePickerAnchor ? 0 : 100}>
                    <DateLocalization>
                      <DateCalendar
                        value={new Date(note.time)}
                        onChange={newDate => {
                          if (onUpdateDate && newDate) onUpdateDate(note.id, newDate.getTime())
                          setDatePickerAnchor(null)
                        }}
                      />
                    </DateLocalization>
                  </DelayedRender>
                </Popover>
              </Box>
            ),
            sx: { pb: 3 },
          }
        }}
      />
      {
        (displayText.trim() || note.archived) && (
          <Tooltip title={note.archived ? "Unarchive Note" : "Archive Note"}>
            <IconButton aria-label={note.archived ? 'Unarchive note' : 'Archive note'} onClick={() => onArchive(note.id, !note.archived)} size="small" sx={{ ml: 1 }}>
              {note.archived ? <UnarchiveIcon fontSize="small" /> : <ArchiveIcon fontSize="small" />}
            </IconButton>
          </Tooltip>
        )
      }
      {
        (note.archived || !displayText.trim()) && (
          <Tooltip title="Delete Note">
            <IconButton aria-label="Delete note" onClick={() => onDelete(note.id)} size="small" sx={{ ml: 1 }} color={note.archived ? "error" : "default"}>
              <DeleteIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        )
      }
    </ListItem >
  )
}

function NotesSection({
  notes,
  onChange,
}: Props) {
  const [activeListRef] = useAutoAnimate<HTMLUListElement>()
  const [showArchived, setShowArchived] = useState(false)

  const activeNotes = useMemo(
    () => (
      notes
        .filter(n => !n.archived)
        .sort((a, b) => b.time - a.time)
    ),
    [notes],
  )
  const archivedNotes = useMemo(
    () => (
      notes
        .filter(n => n.archived)
        .sort((a, b) => b.time - a.time)
    ),
    [notes],
  )

  const handleAddNote = useCallback(() => {
    const newNote: Note = {
      id: generateNoteId(),
      text: '',
      archived: false,
      time: Date.now(),
    }
    onChange([newNote, ...notes])
  }, [notes, onChange])

  const handleUpdateNote = useCallback((id: string, text: string) => {
    onChange(notes.map(n => n.id === id ? { ...n, text } : n))
  }, [notes, onChange])

  const handleUpdateNoteDate = useCallback((id: string, time: number) => {
    onChange(notes.map(n => n.id === id ? { ...n, time } : n))
  }, [notes, onChange])

  const handleUpdateFollowUp = useCallback((note: Note) => {
    onChange(notes.map(n => n.id === note.id ? note : n))
  }, [notes, onChange])

  const handleArchiveNote = useCallback((id: string, archived: boolean) => {
    onChange(notes.map(n => n.id === id ? { ...n, archived } : n))
  }, [notes, onChange])

  const handleDeleteNote = useCallback((id: string) => {
    onChange(notes.filter(n => n.id !== id))
  }, [notes, onChange])

  return (
    <Box sx={{
      width: "100%"
    }}>
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          mb: 1
        }}>
        <Box
          sx={{
            display: "flex",
            alignItems: "center"
          }}>
          <NotesIcon color="action" sx={{ mr: 1 }} />
          <Typography variant="h6">Notes</Typography>
        </Box>
        <Button
          startIcon={<AddIcon />}
          onClick={handleAddNote}
          variant="contained"
          size="small"
        >
          Add Note
        </Button>
      </Box>
      <List disablePadding ref={activeListRef}>
        {activeNotes.map(note => (
          <NoteItem
            key={note.id}
            note={note}
            onUpdate={handleUpdateNote}
            onUpdateDate={handleUpdateNoteDate}
            onUpdateFollowUp={handleUpdateFollowUp}
            onArchive={handleArchiveNote}
            onDelete={handleDeleteNote}
          />
        ))}
        {activeNotes.length === 0 && (
          <Typography variant="body2" color="textSecondary" sx={{ fontStyle: 'italic', py: 1 }}>
            No active notes
          </Typography>
        )}
      </List>
      {archivedNotes.length > 0 && (
        <Box sx={{
          mb: 2
        }}>
          <Button
            onClick={() => setShowArchived(!showArchived)}
            size="small"
            color="inherit"
            sx={{ color: 'text.secondary', textTransform: 'none', fontWeight: 'normal' }}
            startIcon={showArchived ? <CollapseIcon /> : <ExpandIcon />}
          >
            {showArchived ? 'Hide' : 'Show'} Archived Notes ({archivedNotes.length})
          </Button>
          <Collapse in={showArchived}>
            <List disablePadding>
              {archivedNotes.map(note => (
                <NoteItem
                  key={note.id}
                  note={note}
                  onUpdateDate={handleUpdateNoteDate}
                  onArchive={handleArchiveNote}
                  onDelete={handleDeleteNote}
                />
              ))}
            </List>
          </Collapse>
        </Box>
      )}
    </Box>
  )
}

export default NotesSection
