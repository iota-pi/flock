import { type ChangeEvent, type MouseEvent, type SubmitEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Container from '@mui/material/Container'
import IconButton from '@mui/material/IconButton'
import InputAdornment from '@mui/material/InputAdornment'
import TextField from '@mui/material/TextField'
import Typography from '@mui/material/Typography'
import { styled } from '@mui/material/styles'

import { ROUTES } from './routes'
import { resolveRedirectRoute, type RedirectRouteState } from './redirectUtils'
import { useAppStore } from 'src/state/store'
import {
  checkForAppUpdate,
  forceAppUpdate,
  lockThenReload,
  setLoginPageIdle,
  whenNotApplyingAppUpdate,
  whenUpdateCheckSettled,
  whileLoggingIn,
} from 'src/app/appUpdate'
import { isChunkLoadError, recoverFromChunkLoadError } from 'src/app/brokenBuild'
import {
  FingerprintIcon,
  HomeIcon,
  PasswordIcon,
  PersonIcon,
  VisibilityIcon,
  VisibilityOffIcon,
} from '../Icons'
import {
  getSecurityParams,
  loginVault,
  hasBiometricData,
  readBiometricData,
  readStoredMetadata,
  unlockWithBiometrics,
  StaleBiometricKeyError,
  UnsupportedKeyDerivationError,
  type KdfParams,
} from '@vault/client'
import { createLogger } from 'src/utils/logger'
import {
  describeAccountIdProblem,
  formatAccountId,
  isNotFoundError,
  isRateLimitedError,
  normalizeAccountId,
} from '@vault/shared'
import { getBiometricLabel } from '../../utils/biometricLabel'
import { isManualLock } from 'src/app/vault/autoLockStore'
import { goToMigration, isMigrationDeferred, MIN_ACCOUNT_DATA_VERSION } from 'src/migrate/detection'

const log = createLogger('Login')

/** Shown when an account needs the migration app but the server can't be reached */
const ACCOUNT_UPDATE_NEEDS_SERVER =
  "This account's security settings need updating, which needs a connection to the server. " +
  'Check your internet connection and try again.'

/** Shown when the server refuses logins to an account after too many failed ones */
const APP_RELOADING = 'Part of Flock failed to load, so it is updating. The page will reload in a moment.'
const TOO_MANY_ATTEMPTS ='Too many login attempts. Please wait a few minutes and try again.'

/** Shown when the server says the account doesn't exist */
const ACCOUNT_NOT_FOUND = 'Could not find matching account ID and password.'

/** Shown when the server can't be reached and this device has no login parameters for the account */
const SERVER_UNREACHABLE = 'Could not reach the server. Check your internet connection and try again.'

/** How long to wait for the server's login parameters when this device has them cached */
const CACHED_PARAMS_WAIT_MS = 3000


const Root = styled('div')({
  flexGrow: 1,
  overflowY: 'auto',
})
const MainContainer = styled(Container)(({ theme }) => ({
  padding: theme.spacing(4),
  position: 'relative',
}))
const CenterSection = styled('div')({
  alignItems: 'center',
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  justifyContent: 'center',
})
const Section = styled('div')(({ theme }) => ({
  flexGrow: 1,
  paddingBottom: theme.spacing(8),
}))
const FormContent = styled('form')({
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  minWidth: 300,
})
const HomeIconContainer = styled('div')(({ theme }) => ({
  position: 'absolute',
  top: theme.spacing(2),
  left: theme.spacing(2),
}))


type SecurityParams = { salt: string; iterations?: number; saltVersion?: number; kdf?: KdfParams }

type SecurityParamsResult =
  | { kind: 'migrate' }
  | { kind: 'found', params: SecurityParams, reachedServer: boolean }
  | { kind: 'missing', error: unknown }

/**
 * Finds the account's login parameters. With them cached, a slow server doesn't hold up logging in.
 * Without them, the login can't go ahead unless the request succeeds, so it's retried.
 */
async function resolveSecurityParams(account: string): Promise<SecurityParamsResult> {
  const cached = readStoredMetadata(account)
  const cachedParams = cached?.salt
    ? { salt: cached.salt, iterations: cached.iterations, saltVersion: cached.saltVersion, kdf: cached.kdf }
    : null
  try {
    const paramsRequest = getSecurityParams(account, { retry: !cachedParams })
    paramsRequest.catch(() => undefined)
    const params = cachedParams
      ? await Promise.race([
        paramsRequest,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('The server is slow to respond')), CACHED_PARAMS_WAIT_MS)
        }),
      ])
      : await paramsRequest
    // An account below the minimum level holds data this app no longer reads. One still on
    // PBKDF2 always goes: only the migration app derives PBKDF2 keys.
    if (!params.kdf || (params.dataVersion < MIN_ACCOUNT_DATA_VERSION && !isMigrationDeferred(account))) {
      return { kind: 'migrate' }
    }
    return { kind: 'found', params, reachedServer: true }
  } catch (error) {
    log.warn('getSecurityParams failed (offline or network error), checking cached metadata:', error)
    return cachedParams
      ? { kind: 'found', params: cachedParams, reachedServer: false }
      : { kind: 'missing', error }
  }
}

function getMissingParamsMessage(error: unknown): string {
  if (isNotFoundError(error)) return ACCOUNT_NOT_FOUND
  if (isRateLimitedError(error)) return TOO_MANY_ATTEMPTS
  return SERVER_UNREACHABLE
}

/** A ref callback, so it also runs when the password form replaces the biometric button */
function focusOnMount(input: HTMLInputElement | null) {
  input?.focus()
}


function LoginPage() {
  const setUi = useAppStore(state => state.setUi)
  const navigate = useNavigate()
  const location = useLocation()

  const createdAccountId = useAppStore(state => state.account)
  const justCreatedAccount = useAppStore(state => state.justCreatedAccount)
  const updateAuth = useAppStore(state => state.updateAuth)
  const setMessage = useAppStore(state => state.setMessage)

  const [error, setError] = useState('')
  const [password, setPassword] = useState('')
  const [defaultAccount] = useState(() => {
    if (createdAccountId) return createdAccountId
    const biometricData = readBiometricData()
    if (biometricData?.account) return biometricData.account
    const storedMeta = readStoredMetadata()
    if (storedMeta?.account) return storedMeta.account
    return ''
  })
  const [accountInput, setAccountInput] = useState(() => formatAccountId(defaultAccount))
  const [accountError, setAccountError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showPasswordForm, setShowPasswordForm] = useState(false)
  const [loading, setLoading] = useState(false)
  const biometricLabel = getBiometricLabel()
  const [wasManuallyLocked] = useState(isManualLock)
  const hasAutoPromptedRef = useRef(false)
  const mountedRef = useRef(true)
  const biometricUnlockingRef = useRef(false)
  // Whether the user has begun logging in themselves, so an automatic prompt would interrupt them
  const loginStartedRef = useRef(false)
  useEffect(() => {
    loginStartedRef.current = loading || showPasswordForm
  }, [loading, showPasswordForm])
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Without a password entered, reloading into a new version loses nothing, as the account ID is filled
  // in again. The exception is a new account's ID, which the user is being asked to record. This must
  // come before the effect that checks for a new version.
  const isIdle = !password && !justCreatedAccount
  useEffect(() => {
    setLoginPageIdle(isIdle)
    return () => setLoginPageIdle(false)
  }, [isIdle])

  // Pick up a new version of the app before signing in: applying it reloads the page, which would
  // lock a signed-in session (see appUpdate.ts)
  useEffect(() => {
    void checkForAppUpdate()
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkForAppUpdate()
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [])

  const handleClickHome = useCallback(
    () => navigate(ROUTES.welcome.path),
    [navigate],
  )

  const navigateToNextRoute = useCallback(
    () => navigate(resolveRedirectRoute(
      location.state as RedirectRouteState | null,
      ROUTES.prayer.path,
      location.pathname,
    )),
    [location.state, location.pathname, navigate],
  )

  const failLogin = useCallback(
    (message: string) => {
      updateAuth({ account: '' })
      setError(message)
    },
    [updateAuth],
  )

  const handleSubmit = useCallback(
    async (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (!password || loading) return
      // Checked here, so that an ID that can't exist never reaches the server or counts as a failure
      const accountProblem = describeAccountIdProblem(accountInput)
      if (accountProblem) {
        setAccountError(accountProblem)
        return
      }
      const account = normalizeAccountId(accountInput)
      setLoading(true)
      setError('')
      updateAuth({ account })

      const result = await resolveSecurityParams(account)
      if (result.kind === 'migrate') {
        goToMigration(account)
        return
      }
      if (result.kind === 'missing') {
        failLogin(getMissingParamsMessage(result.error))
        setLoading(false)
        return
      }

      const { params, reachedServer } = result
      try {
        const { keyDerivationUpgraded, biometricsCleared } = await whileLoggingIn(async () => {
          const loginResult = await loginVault({
            account,
            password,
            salt: params.salt,
            kdf: params.kdf,
            iterations: params.iterations,
            saltVersion: params.saltVersion,
          })
          updateAuth({ loggedIn: true })
          return loginResult
        })
        setUi({ justCreatedAccount: false })
        if (keyDerivationUpgraded) {
          let message = 'We upgraded the encryption on your account, so your other devices will ask you to log in again.'
          if (biometricsCleared) {
            message += ` ${biometricLabel} unlock was turned off on this device; you can re-enable it in Settings.`
          }
          setMessage({ severity: 'info', message })
        }

        navigateToNextRoute()
      } catch (error) {
        if (error instanceof UnsupportedKeyDerivationError) {
          // Cached key derivation parameters this app no longer accepts (PBKDF2, a legacy salt).
          // Only the migration app reads them, and it needs the server, so without the server
          // there's nothing to send the user to yet.
          if (reachedServer) {
            goToMigration(account)
          } else {
            failLogin(ACCOUNT_UPDATE_NEEDS_SERVER)
          }
          return
        }
        if (isRateLimitedError(error)) {
          failLogin(TOO_MANY_ATTEMPTS)
          return
        }
        if (isChunkLoadError(error)) {
          log.warn('Part of the app failed to load; updating', error)
          failLogin(APP_RELOADING)
          void recoverFromChunkLoadError({ showWarning: failLogin, applyUpdate: forceAppUpdate, reload: lockThenReload })
          return
        }
        log.error('Error during vault initialization:', error)
        failLogin(error instanceof Error ? error.message : 'Login failed.')
      } finally {
        setLoading(false)
      }
    },
    [accountInput, biometricLabel, failLogin, loading, navigateToNextRoute, password, setMessage, setUi, updateAuth],
  )
  const handleClickBiometricUnlock = useCallback(
    async () => {
      // The browser refuses a second request while one is open. A tap can land just after the automatic
      // prompt starts, before `loading` has disabled the button.
      if (biometricUnlockingRef.current) return
      biometricUnlockingRef.current = true
      setLoading(true)
      setError('')
      try {
        const account = normalizeAccountId(accountInput)
        updateAuth({ account })
        await whileLoggingIn(async () => {
          await unlockWithBiometrics(account)
          updateAuth({ loggedIn: true })
        })
        setUi({ justCreatedAccount: false })
        navigateToNextRoute()
      } catch (err: unknown) {
        log.error('Biometric unlock failed', err)
        setShowPasswordForm(true)
        if (isChunkLoadError(err)) {
          setError(APP_RELOADING)
          void recoverFromChunkLoadError({ showWarning: setError, applyUpdate: forceAppUpdate, reload: lockThenReload })
        } else if (err instanceof StaleBiometricKeyError) {
          setError(
            `Your password or account security changed on another device, so ${biometricLabel} unlock was turned off. `
            + 'Please log in with your password.',
          )
        } else if (err instanceof Error && err.name === 'NotAllowedError') {
          setError(`${biometricLabel} unlock was cancelled. Enter your password instead or try again.`)
        } else {
          setError(`${biometricLabel} unlock failed. Please use your password.`)
        }
      } finally {
        biometricUnlockingRef.current = false
        setLoading(false)
      }
    },
    [accountInput, biometricLabel, navigateToNextRoute, setUi, updateAuth],
  )

  useEffect(() => {
    if (!hasBiometricData() || !accountInput || justCreatedAccount || hasAutoPromptedRef.current) {
      return
    }
    if (wasManuallyLocked) {
      hasAutoPromptedRef.current = true
      return
    }

    const prompt = () => {
      hasAutoPromptedRef.current = true
      // A new version found at launch (or as the app locks) reloads the page before the user
      // unlocks, instead of waiting for the next launch (see appUpdate.ts). The same goes for an app
      // that locked to reload, and either way the next page prompts. If the new version doesn't take
      // over, this one prompts after all, unless the user has started logging in by then.
      void whenUpdateCheckSettled().then(whenNotApplyingAppUpdate).then(() => {
        if (!mountedRef.current || loginStartedRef.current) return
        void handleClickBiometricUnlock()
      })
    }
    if (document.visibilityState !== 'hidden') {
      prompt()
      return
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && !hasAutoPromptedRef.current) {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
        prompt()
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [accountInput, justCreatedAccount, handleClickBiometricUnlock, wasManuallyLocked])

  const handleClickCreate = useCallback(
    () => {
      navigate(ROUTES.signup.path)
    },
    [navigate],
  )
  const handleChangeAccount = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      setAccountInput(event.target.value)
      setAccountError('')
      setError('')
    },
    [],
  )
  const handleChangePassword = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      setPassword(event.target.value)
      setError('')
    },
    [],
  )
  const handleClickVisibility = useCallback(
    () => setShowPassword(p => !p),
    [],
  )
  const handleMouseDownVisibility = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => event.stopPropagation(),
    [],
  )

  const canUseBiometrics = hasBiometricData() && Boolean(accountInput)

  return (
    <Root>
      <MainContainer maxWidth="sm">
        <HomeIconContainer>
          <IconButton
            data-cy="back-button"
            onClick={handleClickHome}
            size="large"
          >
            <HomeIcon />
          </IconButton>
        </HomeIconContainer>

        <CenterSection>
          <Link to={ROUTES.welcome.path}>
            <img
              src="/flock.png"
              alt=""
              width="300"
              height="300"
            />
          </Link>
        </CenterSection>

        <Section>
          {justCreatedAccount && (
            <Box sx={{
              mb: 4
            }}>
              <Alert severity="success">
                Account successfully created!
                Please record your account ID and password and login again to continue.
              </Alert>
            </Box>
          )}

          {!justCreatedAccount && (
            <Typography variant="h4" gutterBottom align="center">
              {defaultAccount ? 'Locked' : 'Login'}
            </Typography>
          )}

          {canUseBiometrics && !showPasswordForm ? (
            <Box sx={{ mb: 4 }}>
              <Button
                color="primary"
                data-cy="biometric-login"
                disabled={loading}
                fullWidth
                onClick={handleClickBiometricUnlock}
                size="large"
                startIcon={<FingerprintIcon />}
                variant="contained"
              >
                Unlock with {biometricLabel}
              </Button>

              <Box sx={{ mt: 2, textAlign: 'center' }}>
                <Button
                  color="primary"
                  fullWidth
                  onClick={() => setShowPasswordForm(true)}
                  variant="text"
                >
                  Login with password instead
                </Button>
              </Box>
            </Box>
          ) : (
            <FormContent onSubmit={handleSubmit}>
              <Box
                sx={{
                  display: "flex",
                  flexGrow: 1,
                  mb: 2
                }}>
                <TextField
                  autoComplete="username"
                  error={!!accountError}
                  fullWidth
                  helperText={accountError}
                  id="username"
                  slotProps={{
                    htmlInput: {
                      autoCapitalize: 'none',
                      autoCorrect: 'off',
                      spellCheck: false,
                    },
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <PersonIcon />
                        </InputAdornment>
                      ),
                    }
                  }}
                  label="Account ID"
                  name="username"
                  onChange={handleChangeAccount}
                  value={accountInput}
                  variant="standard"
                />
              </Box>

              <Box
                sx={{
                  display: "flex",
                  flexGrow: 1,
                  mb: 2
                }}>
                <TextField
                  autoComplete="current-password"
                  fullWidth
                  id="current-password"
                  inputRef={defaultAccount && !justCreatedAccount ? focusOnMount : undefined}
                  slotProps={{
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <PasswordIcon />
                        </InputAdornment>
                      ),
                      endAdornment: (
                        <InputAdornment position="end">
                          <IconButton
                            onClick={handleClickVisibility}
                            onMouseDown={handleMouseDownVisibility}
                            size="large"
                          >
                            {showPassword ? <VisibilityOffIcon /> : <VisibilityIcon />}
                          </IconButton>
                        </InputAdornment>
                      ),
                    }
                  }}
                  label="Password"
                  name="password"
                  onChange={handleChangePassword}
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  variant="standard"
                />
              </Box>

              <Button
                color="primary"
                data-cy="login"
                disabled={!accountInput || !password}
                loading={loading}
                size="large"
                type="submit"
                variant="contained"
              >
                Login
              </Button>

              {canUseBiometrics && (
                <Box sx={{ mt: 2, textAlign: 'center' }}>
                  <Button
                    color="primary"
                    disabled={loading}
                    fullWidth
                    startIcon={<FingerprintIcon />}
                    onClick={handleClickBiometricUnlock}
                    variant="text"
                  >
                    Unlock with {biometricLabel} instead
                  </Button>
                </Box>
              )}
            </FormContent>
          )}

          {error && (
            <Box sx={{ mt: 3 }}>
              <Alert
                severity="error"
                onClose={() => setError('')}
                data-cy="login-error"
              >
                {error}
              </Alert>
            </Box>
          )}
        </Section>

        <Section>
          <FormContent>
            <Button
              color="primary"
              data-cy="create-account"
              onClick={handleClickCreate}
              size="large"
              variant="text"
            >
              Create a New Account
            </Button>
          </FormContent>
        </Section>
      </MainContainer>
    </Root>
  )
}

export default LoginPage
