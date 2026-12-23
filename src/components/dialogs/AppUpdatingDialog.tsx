import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogContent from '@mui/material/DialogContent'
import Typography from '@mui/material/Typography'

import { useAppStore } from '../../state/store'
import DelayedRender from '../ui/DelayedRender'

/** Most updates reload the page sooner than this, and a dialog that flashed up would only distract */
export const UPDATING_DIALOG_DELAY_MS = 500

/**
 * Says why Flock is locking or about to reload, and stops anything being typed that the reload would
 * lose. It can't be closed, but goes away if the update doesn't go through.
 */
export default function AppUpdatingDialog() {
  const applying = useAppStore(state => state.appUpdateApplying)
  if (!applying) return null

  return (
    <DelayedRender delayMs={UPDATING_DIALOG_DELAY_MS}>
      <Dialog
        open
        aria-labelledby="app-updating-title"
        // Above everything else, as the page behind it is on its way out
        sx={{ zIndex: 'tooltip' }}
      >
        <DialogContent sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <CircularProgress size={24} aria-hidden />
          <Typography id="app-updating-title">Updating Flock…</Typography>
        </DialogContent>
      </Dialog>
    </DelayedRender>
  )
}
