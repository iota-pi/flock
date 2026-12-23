import { useCallback, useEffect, useState } from 'react'
import type { ZxcvbnResult } from '@zxcvbn-ts/core'
import { forceAppUpdate, lockThenReload } from 'src/app/appUpdate'
import { recoverFromChunkLoadError } from 'src/app/brokenBuild'
import { createLogger } from 'src/utils/logger'
import { getPasswordEstimator } from 'src/utils/passwordEstimator'
import customDomainWords from '../utils/customDomainWords'

const log = createLogger('usePasswordStrength')

const MIN_PASSWORD_LENGTH = 10
const MIN_PASSWORD_STRENGTH = 3

/**
 * Why passwords can't be scored:
 * - `offline`: the dictionaries couldn't be fetched, and the device is offline
 * - `failed`: they couldn't be fetched, and trying again may work
 * - `needsReload`: trying again failed too. A build that's no longer deployed needs the new version, and
 *   some browsers may remember a failed import until the page reloads (Chromium 156 fetches it again).
 */
export type PasswordCheckFailure = 'offline' | 'failed' | 'needsReload'

interface PasswordFeedback {
  score: number,
  error: string,
  feedback: ZxcvbnResult['feedback'],
  scoredPassword: string,
}

export interface PasswordStrength extends PasswordFeedback {
  /** Whether this password has been scored and is good enough. Never submit one that isn't. */
  accepted: boolean,
  /** Whether this password is still waiting for its score */
  pending: boolean,
  failure: PasswordCheckFailure | null,
  /** Tries to load the dictionaries again, without reloading the page */
  retry: () => Promise<void>,
  /**
   * Reloads the page, into the new version if there is one, which loses what the user has typed (and
   * locks the vault). Only call it when the user asks to reload.
   */
  reload: () => Promise<void>,
}

async function scorePassword(password: string) {
  const estimator = await getPasswordEstimator()
  const mainScore = estimator.check(password, customDomainWords)
  const harshScore = estimator.check(password.slice(3), customDomainWords)
  mainScore.score = Math.min(mainScore.score, harshScore.score) as ZxcvbnResult['score']
  return mainScore
}

function getPasswordError(password: string, strength: ZxcvbnResult): string {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Please use a password that is at least ${MIN_PASSWORD_LENGTH} characters long`
  }
  if (strength.feedback.warning) return strength.feedback.warning
  if (strength.score < MIN_PASSWORD_STRENGTH) return 'Please choose a stronger password'
  return ''
}

const DEFAULT_RESULT: PasswordFeedback = {
  score: 0,
  error: '',
  feedback: { warning: '', suggestions: [] },
  scoredPassword: '',
}

export function usePasswordStrength(password: string): PasswordStrength {
  const [result, setResult] = useState(DEFAULT_RESULT)
  const [failure, setFailure] = useState<PasswordCheckFailure | null>(null)

  // Derived state: if password has changed but not yet scored, return defaults
  // This avoids flashing stale data or invalid empty states
  const scored = password === result.scoredPassword
  const effectiveResult = scored ? result : DEFAULT_RESULT

  useEffect(() => {
    // After a failure, `retry` decides when to try again
    if (!password || scored || failure) return undefined

    let cancelled = false
    scorePassword(password).then(passwordStrength => {
      if (cancelled) return
      setResult({
        score: Math.max(passwordStrength.score, 1),
        feedback: passwordStrength.feedback,
        error: getPasswordError(password, passwordStrength),
        scoredPassword: password,
      })
    }).catch(error => {
      if (cancelled) return
      log.warn('Could not score the password', error)
      setFailure(navigator.onLine ? 'failed' : 'offline')
    })

    return () => {
      cancelled = true
    }
  }, [password, scored, failure])

  const retry = useCallback(async () => {
    try {
      await getPasswordEstimator()
      setFailure(null)
    } catch (error) {
      log.warn('Could not load the password dictionaries again', error)
      setFailure(navigator.onLine ? 'needsReload' : 'offline')
    }
  }, [])

  const reload = useCallback(async () => {
    // Reloading while offline would lose what's been typed and fix nothing
    if (!navigator.onLine) {
      setFailure('offline')
      return
    }
    // If it has already reloaded in the last few minutes, the recovery only warns, to avoid a reload
    // loop. The user asking again isn't a loop, so reload anyway.
    await recoverFromChunkLoadError({
      showWarning: lockThenReload,
      applyUpdate: forceAppUpdate,
      reload: lockThenReload,
    })
  }, [])

  return {
    ...effectiveResult,
    accepted: !!password && scored && !result.error,
    pending: !!password && !scored && !failure,
    failure: password && !scored ? failure : null,
    retry,
    reload,
  }
}
