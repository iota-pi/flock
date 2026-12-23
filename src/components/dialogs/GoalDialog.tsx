import { type ChangeEvent, useCallback, useState } from 'react'
import Button from '@mui/material/Button'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import IconButton from '@mui/material/IconButton'
import InputAdornment from '@mui/material/InputAdornment'
import TextField from '@mui/material/TextField'
import Typography from '@mui/material/Typography'

import { useMetadata } from '../../state/selectors'
import { createLogger } from 'src/utils/logger'
import { ResetIcon, SaveIcon, WarningIcon } from '../Icons'

const log = createLogger('GoalDialog')


interface Props {
  naturalGoal: number,
  onClose: () => void,
  open: boolean,
}


function GoalDialog({
  naturalGoal,
  onClose,
  open,
}: Props) {
  const [goal, setGoal] = useMetadata('prayerGoal', naturalGoal)
  const [newGoal, setNewGoal] = useState(goal.toString())
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setNewGoal(goal.toString())
    }
  }

  const numericValue = parseInt(newGoal)
  const hintMessage = numericValue > 0 ? undefined : 'Please enter a positive number'
  const error = !!hintMessage
  const warning = !!newGoal && parseInt(newGoal) < naturalGoal

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const value = event.target.value
      setNewGoal(value)
    },
    [],
  )
  const handleDone = useCallback(
    () => {
      if (!error && parseInt(newGoal) !== goal) {
        setGoal(parseInt(newGoal)).catch(log.error)
      }
      onClose()
    },
    [error, goal, newGoal, onClose, setGoal],
  )
  const handleReset = useCallback(
    () => {
      setNewGoal(naturalGoal.toString())
    },
    [naturalGoal],
  )
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
        event.preventDefault()
        if (event.target instanceof HTMLElement) {
          event.target.blur()
        }
      }
    },
    [],
  )

  return (
    <Dialog
      open={open}
      onClose={onClose}
    >
      <DialogTitle>
        Customise Daily Prayer Goal
      </DialogTitle>

      <DialogContent>
        <Typography sx={{ mb: 2 }}>
          To be able to pray for all your prayer items in their target time frames,
          set your prayer goal to
          {' '}
          <strong>{naturalGoal}</strong>
          {' '}
          or more.
        </Typography>

        <div>
          <TextField
            aria-label="Prayer Goal"
            error={error}
            fullWidth
            helperText={hintMessage}
            label="Prayer Goal"
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            type="number"
            value={newGoal}
            variant="outlined"
            slotProps={{
              htmlInput: {
                enterKeyHint: 'done',
              },
              input: {
                endAdornment: (
                  <InputAdornment position="end">
                    <IconButton
                      aria-label="Reset goal to natural value"
                      disabled={parseInt(newGoal) === naturalGoal}
                      onClick={handleReset}
                      size="large"
                    >
                      <ResetIcon />
                    </IconButton>
                  </InputAdornment>
                ),
                'data-cy': 'dialog-goal-input',
              },
            }}
          />
        </div>
      </DialogContent>

      <DialogActions>
        <Button
          onClick={onClose}
          variant="outlined"
          fullWidth
          data-cy='dialog-cancel'
        >
          Cancel
        </Button>

        <Button
          disabled={error}
          color={warning ? 'secondary' : 'primary'}
          fullWidth
          onClick={handleDone}
          startIcon={warning ? <WarningIcon /> : <SaveIcon />}
          variant="contained"
          data-cy='dialog-confirm'
        >
          Done
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export default GoalDialog
