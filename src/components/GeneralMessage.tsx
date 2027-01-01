import { type SyntheticEvent, useCallback, useState } from 'react'
import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import IconButton from '@mui/material/IconButton'
import Snackbar, { type SnackbarCloseReason } from '@mui/material/Snackbar'

import { RemoveIcon } from './Icons'
import { useAppStore } from '../state/store'

const AUTO_HIDE_MS = 6000
/** Longer, as there's something to decide and not just to read */
const AUTO_HIDE_WITH_ACTION_MS = 8000


function GeneralMessage() {
  const clearMessage = useAppStore(state => state.clearMessage)
  const data = useAppStore(state => state.message)
  const { action, message, severity } = data || {}

  const [open, setOpen] = useState(false)
  const handleClose = useCallback(() => setOpen(false), [])
  const handleSnackbarClose = useCallback(
    (_event: Event | SyntheticEvent, reason: SnackbarCloseReason) => {
      // Carrying on with something else mustn't take away the chance to undo
      if (action && reason === 'clickaway') return
      setOpen(false)
    },
    [action],
  )
  const handleAction = useCallback(
    () => {
      action?.onClick()
      setOpen(false)
    },
    [action],
  )
  const handleExited = useCallback(
    () => clearMessage(),
    [clearMessage],
  )

  // Derived state to open snackbar when message changes. Repeats of a plain message are the same one,
  // but each action is its own, even with the same text (such as archiving two people called Alice).
  const [shown, setShown] = useState({ action, message, count: 0 })
  if (message !== shown.message || action !== shown.action) {
    setShown({ action, message, count: shown.count + 1 })
    if (message) {
      setOpen(true)
    }
  }

  if (!data) return null

  return (
    <Snackbar
      // A new message gets its full time on screen
      key={shown.count}
      open={open}
      autoHideDuration={action ? AUTO_HIDE_WITH_ACTION_MS : AUTO_HIDE_MS}
      onClose={handleSnackbarClose}
      slotProps={{
        transition: {
          onExited: handleExited,
        },
      }}
    >
      <Alert
        action={action && (
          <>
            <Button color="inherit" data-cy="message-action" onClick={handleAction} size="small">
              {action.label}
            </Button>
            <IconButton aria-label="Close" color="inherit" onClick={handleClose} size="small">
              <RemoveIcon fontSize="small" />
            </IconButton>
          </>
        )}
        onClose={handleClose}
        severity={severity}
        sx={{ overflowWrap: 'anywhere' }}
      >
        {message}
      </Alert>
    </Snackbar>
  )
}

export default GeneralMessage
