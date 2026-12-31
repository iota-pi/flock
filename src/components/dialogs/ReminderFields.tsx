import { useId, type ChangeEvent } from 'react'
import Box from '@mui/material/Box'
import FormHelperText from '@mui/material/FormHelperText'
import IconButton from '@mui/material/IconButton'
import Stack from '@mui/material/Stack'
import TextField from '@mui/material/TextField'
import ToggleButton from '@mui/material/ToggleButton'
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup'

import { DAY_NAMES, formatReminderTime, REMINDER_TIMES } from '../../utils/reminderSchedule'
import type { Reminder } from '../../vault/types'
import { DeleteIcon } from '../Icons'

/** Filled in when chosen, as MUI's tint has too little contrast in dark mode */
const dayButtonSx = {
  minWidth: 0,
  px: 0,
  '&&.Mui-selected': { bgcolor: 'primary.main', color: 'primary.contrastText' },
  '&&.Mui-selected:hover': { bgcolor: 'primary.dark' },
}

interface Props {
  disabled: boolean
  isDuplicate: boolean
  /** For screen readers, such as "Reminder 1" */
  label: string
  onChange: (changes: Partial<Reminder>) => void
  /** Without this the reminder can't be removed */
  onRemove?: () => void
  reminder: Reminder
}

export default function ReminderFields({ disabled, isDuplicate, label, onChange, onRemove, reminder }: Props) {
  const daysErrorId = useId()
  const noDays = reminder.days.length === 0

  return (
    <Box role="group" aria-label={label} data-cy="subscription-reminder">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
        {/* The browser's own select, which phones show as a wheel or list. A time input could be given
            times between the notifier's 15-minute steps. */}
        <TextField
          data-cy="subscription-time-select"
          disabled={disabled}
          error={isDuplicate}
          fullWidth
          helperText={isDuplicate ? 'Another reminder has this time' : undefined}
          label="Time"
          onChange={(event: ChangeEvent<HTMLInputElement>) => onChange({ time: event.target.value })}
          select
          slotProps={{ select: { native: true } }}
          value={reminder.time}
        >
          {REMINDER_TIMES.map(time => (
            <option key={time} value={time}>{formatReminderTime(time)}</option>
          ))}
        </TextField>
        {onRemove && (
          <IconButton
            aria-label={`Remove ${formatReminderTime(reminder.time)} reminder`}
            data-cy="subscription-remove-reminder"
            disabled={disabled}
            onClick={onRemove}
            sx={{ mt: 1 }}
          >
            <DeleteIcon />
          </IconButton>
        )}
      </Stack>

      <ToggleButtonGroup
        aria-describedby={noDays ? daysErrorId : undefined}
        aria-label="Days"
        color="primary"
        disabled={disabled}
        fullWidth
        onChange={(_event, days: number[]) => onChange({ days })}
        size="small"
        sx={{ mt: 1 }}
        value={reminder.days}
      >
        {DAY_NAMES.map((name, day) => (
          <ToggleButton key={name} value={day} aria-label={name} sx={dayButtonSx}>
            {name[0]}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
      {noDays && (
        <FormHelperText error id={daysErrorId}>Choose at least one day</FormHelperText>
      )}
    </Box>
  )
}
