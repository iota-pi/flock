import { useNavigate } from 'react-router'
import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import Snackbar from '@mui/material/Snackbar'

import { openNotificationTarget } from '../app/notificationMessages'
import { useAppStore } from '../state/store'

/**
 * A prayer reminder that came while Flock was focused, when the service worker shows no notification.
 * It stays until it's answered or today's prayers are finished, as the user may have stepped away. It's
 * at the top, below the app bar, to keep clear of the other snackbars.
 */
export default function PrayerReminderSnackbar() {
  const target = useAppStore(state => state.prayerReminderTarget)
  const setUi = useAppStore(state => state.setUi)
  const navigate = useNavigate()
  if (target === null) return null

  const handleDismiss = () => setUi({ prayerReminderTarget: null })
  const handleOpen = () => {
    handleDismiss()
    openNotificationTarget(target, navigate)
  }

  return (
    <Snackbar
      open
      anchorOrigin={{ vertical: 'top', horizontal: 'center' }}
      sx={{ mt: 7 }}
    >
      <Alert
        severity="info"
        variant="filled"
        action={
          <>
            <Button
              color="inherit"
              size="small"
              onClick={handleDismiss}
              sx={{ textTransform: 'none' }}
            >
              Dismiss
            </Button>
            <Button
              color="inherit"
              data-cy="prayer-reminder-open"
              size="small"
              variant="outlined"
              onClick={handleOpen}
              sx={{ ml: 1, borderColor: 'rgba(255,255,255,0.7)', textTransform: 'none', fontWeight: 600 }}
            >
              Pray
            </Button>
          </>
        }
        sx={{ width: '100%', alignItems: 'center' }}
      >
        Time to pray for your flock.
      </Alert>
    </Snackbar>
  )
}
