import { type FormEvent, useState } from 'react'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Checkbox from '@mui/material/Checkbox'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import FormControlLabel from '@mui/material/FormControlLabel'
import MenuItem from '@mui/material/MenuItem'
import Stack from '@mui/material/Stack'
import TextField from '@mui/material/TextField'
import Typography from '@mui/material/Typography'

import { useToday } from '../../hooks/useToday'
import { ITEM_LIMITS } from '../../shared/constants/limits'
import type { Occasion } from '../../shared/schemas/items'
import { generateNoteId } from '../../utils'
import { toFollowUpDate } from '../../utils/followUps'
import {
  getKindName,
  isLabelTooLong,
  OCCASION_KINDS,
  parseOccasionDate,
  toOccasionDate,
} from '../../utils/occasions'


const MONTHS = Array.from({ length: 12 }, (_, index) => (
  new Date(2000, index).toLocaleDateString(undefined, { month: 'long' })
))

interface Props {
  allowBirthday: boolean,
  /** The kind a new occasion starts as */
  defaultKind: string,
  /** The occasion to change, or none to add one */
  occasion?: Occasion,
  onClose: () => void,
  onDelete: (occasion: Occasion) => void,
  onSave: (occasion: Occasion) => void,
}

/** Reads a whole number, or NaN for anything else (`Number` would read "" as 0 and "1e1" as 10) */
function parseWhole(text: string): number {
  return /^\d+$/.test(text.trim()) ? Number(text) : NaN
}

/** Adds or changes a birthday or other date. Mount it when it opens, as it starts from `occasion`. */
function OccasionDialog({ allowBirthday, defaultKind, occasion, onClose, onDelete, onSave }: Props) {
  const today = useToday()
  const initialDate = occasion && parseOccasionDate(occasion.date)
  const [kind, setKind] = useState(occasion?.kind ?? defaultKind)
  const [label, setLabel] = useState(occasion?.label ?? '')
  const [day, setDay] = useState(String(initialDate?.day ?? ''))
  const [month, setMonth] = useState<number | ''>(initialDate?.month ?? '')
  const [year, setYear] = useState(String(initialDate?.year ?? ''))
  const [once, setOnce] = useState(occasion?.repeats === 'once')

  const isBirthday = kind === 'birthday'
  const isOnce = once && !isBirthday
  const needsLabel = kind === 'other'
  const kinds: string[] = OCCASION_KINDS.filter(option => option !== 'birthday' || allowBirthday || isBirthday)
  // A kind from a later version of the app stays as it is unless another is chosen
  if (!kinds.includes(kind)) kinds.push(kind)

  const date = month === '' ? undefined : toOccasionDate({
    day: parseWhole(day),
    month,
    year: year.trim() ? parseWhole(year) : undefined,
  })
  const yearIsPartial = year.trim().length > 0 && year.trim().length < 4
  const isFuture = isBirthday && !!year.trim() && !!date && date > toFollowUpDate(today)
  const dateError = (
    (day.trim() && month !== '' && !yearIsPartial && !date && 'This date doesn’t exist')
    || (isFuture && 'A birthday can’t be in the future')
    || ''
  )
  const needsYear = isOnce && !year.trim()
  const hint = yearIsPartial
    ? 'Write all four digits of the year'
    : isOnce ? 'A date that doesn’t repeat needs a year' : 'Leave the year blank if you don’t know it'
  const labelTooLong = isLabelTooLong(label)
  const canSave = (
    !!date && !dateError && !needsYear
    && (isBirthday || (!labelTooLong && (!needsLabel || !!label.trim())))
  )

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!canSave || !date) return
    // Keeps any fields that a later version of the app added
    const { label: _label, ...rest } = occasion ?? { id: generateNoteId() }
    const repeats = occasion && occasion.repeats !== 'once' ? occasion.repeats : 'yearly'
    onSave({
      ...rest,
      kind,
      date,
      repeats: isOnce ? 'once' : repeats,
      ...(!isBirthday && label.trim() && { label: label.trim() }),
    } as Occasion)
  }

  return (
    <Dialog fullWidth maxWidth="xs" onClose={onClose} open>
      <Box component="form" noValidate onSubmit={handleSubmit}>
        <DialogTitle>{occasion ? 'Edit date' : 'Add date'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <TextField
              data-cy="occasion-kind"
              fullWidth
              label="Occasion"
              onChange={event => setKind(event.target.value)}
              select
              value={kind}
            >
              {kinds.map(option => (
                <MenuItem key={option} value={option}>{getKindName(option)}</MenuItem>
              ))}
            </TextField>

            {!isBirthday && (
              <TextField
                error={labelTooLong}
                fullWidth
                helperText={labelTooLong
                  ? `Description must be ${ITEM_LIMITS.OCCASION_LABEL_MAX} characters or less`
                  : undefined}
                label={needsLabel ? 'Description' : 'Description (optional)'}
                onChange={event => setLabel(event.target.value)}
                placeholder={kind === 'remembrance' ? 'Mum’s death' : kind === 'anniversary' ? 'Wedding anniversary' : 'Baptism'}
                required={needsLabel}
                value={label}
              />
            )}

            <Stack direction="row" spacing={1}>
              <TextField
                error={!!dateError}
                label="Day"
                onChange={event => setDay(event.target.value)}
                required
                slotProps={{ htmlInput: { inputMode: 'numeric', maxLength: 2 } }}
                sx={{ flex: 2 }}
                value={day}
              />
              <TextField
                data-cy="occasion-month"
                error={!!dateError}
                label="Month"
                onChange={event => setMonth(Number(event.target.value))}
                required
                select
                sx={{ flex: 4 }}
                value={month}
              >
                {MONTHS.map((name, index) => (
                  <MenuItem key={name} value={index + 1}>{name}</MenuItem>
                ))}
              </TextField>
              <TextField
                error={!!dateError}
                label="Year"
                onChange={event => setYear(event.target.value)}
                required={isOnce}
                slotProps={{ htmlInput: { inputMode: 'numeric', maxLength: 4 } }}
                sx={{ flex: 3 }}
                value={year}
              />
            </Stack>
            <Typography color={dateError ? 'error' : 'textSecondary'} role={dateError ? 'alert' : undefined} variant="caption">
              {dateError || hint}
            </Typography>

            {!isBirthday && (
              <FormControlLabel
                control={<Checkbox checked={!once} onChange={event => setOnce(!event.target.checked)} />}
                label="Repeats every year"
              />
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          {occasion && (
            <Button color="error" fullWidth onClick={() => onDelete(occasion)} variant="outlined">Delete</Button>
          )}
          <Button fullWidth onClick={onClose} variant="outlined">Cancel</Button>
          <Button data-cy="save-occasion" disabled={!canSave} fullWidth type="submit" variant="contained">Save</Button>
        </DialogActions>
      </Box>
    </Dialog>
  )
}

export default OccasionDialog
