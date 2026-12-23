import type { SyntheticEvent } from 'react'
import Alert from '@mui/material/Alert'
import Snackbar, { type SnackbarCloseReason } from '@mui/material/Snackbar'

import type { UpdateNotice } from '../app/updateNotice'
import { useAppStore } from '../state/store'

const MESSAGES: Record<UpdateNotice, string> = {
  updated: 'Flock was updated.',
  forced: 'Flock had to update to keep working.',
  forcedLock: 'Flock had to update to keep working, so it locked.',
}

export const UPDATED_MESSAGE_MS = 6000

/**
 * Says that the page reloaded because Flock was updated. It's at the top, over the login page's picture,
 * to keep clear of the login form and the other snackbars.
 */
export default function AppUpdatedSnackbar() {
  const notice = useAppStore(state => state.appUpdateNotice)
  const setUi = useAppStore(state => state.setUi)
  if (!notice) return null

  const handleClose = (_event: Event | SyntheticEvent, reason?: SnackbarCloseReason) => {
    // Starting to log in shouldn't cut it short
    if (reason !== 'clickaway') setUi({ appUpdateNotice: null })
  }

  return (
    <Snackbar
      open
      autoHideDuration={UPDATED_MESSAGE_MS}
      anchorOrigin={{ vertical: 'top', horizontal: 'center' }}
      onClose={handleClose}
    >
      <Alert severity="info" role="status" onClose={handleClose}>
        {MESSAGES[notice]}
      </Alert>
    </Snackbar>
  )
}
