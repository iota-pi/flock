import { useCallback, useEffect, useState } from 'react'
import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import Typography from '@mui/material/Typography'

import type { PasswordCheckFailure, PasswordStrength } from 'src/hooks/usePasswordStrength'
import { useAppStore } from 'src/state/store'

/** How long a score can take before saying it's on its way, so that normal loading shows nothing */
export const PENDING_MESSAGE_DELAY_MS = 1_000

function describeFailure(failure: PasswordCheckFailure, loggedIn: boolean): string {
  switch (failure) {
    case 'offline':
      return 'Flock can\'t check your password\'s strength while you\'re offline. Connect to the internet and try again.'
    case 'failed':
      return 'Flock couldn\'t load what it needs to check your password\'s strength.'
    case 'needsReload':
      return 'Flock still can\'t check your password\'s strength, and needs to reload. '
        + `You'll have to enter your password again${loggedIn ? ', and Flock will be locked' : ''}.`
  }
}

/** Says why a password can't be used yet when it hasn't been scored, and offers a way forward */
export default function PasswordCheckStatus({ strength }: { strength: PasswordStrength }) {
  const { failure, pending, retry, reload } = strength
  const loggedIn = useAppStore(state => state.loggedIn)
  const [slow, setSlow] = useState(false)
  const [working, setWorking] = useState(false)

  useEffect(() => {
    if (!pending) return undefined
    const timer = setTimeout(() => setSlow(true), PENDING_MESSAGE_DELAY_MS)
    return () => {
      clearTimeout(timer)
      setSlow(false)
    }
  }, [pending])

  const needsReload = failure === 'needsReload'
  const handleClick = useCallback(async () => {
    setWorking(true)
    try {
      await (needsReload ? reload() : retry())
    } finally {
      setWorking(false)
    }
  }, [needsReload, reload, retry])

  if (failure) {
    return (
      <Alert
        severity="error"
        sx={{ mb: 2 }}
        action={
          <Button
            color="inherit"
            data-cy="password-check-retry"
            loading={working}
            onClick={handleClick}
            size="small"
          >
            {needsReload ? 'Reload' : 'Try again'}
          </Button>
        }
      >
        {describeFailure(failure, loggedIn)}
      </Alert>
    )
  }

  if (pending && slow) {
    return (
      <Typography color="text.secondary" role="status" sx={{ mb: 1 }}>
        Checking your password&apos;s strength...
      </Typography>
    )
  }

  return null
}
