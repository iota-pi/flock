import { useEffect, useState } from 'react'
import { ZxcvbnFactory } from '@zxcvbn-ts/core'
import type { ZxcvbnResult } from '@zxcvbn-ts/core'
import customDomainWords from '../utils/customDomainWords'

const MIN_PASSWORD_LENGTH = 10
const MIN_PASSWORD_STRENGTH = 3

interface PasswordFeedback {
  score: number,
  error: string,
  feedback: ZxcvbnResult['feedback'],
  scoredPassword: string,
}

let zxcvbn: ZxcvbnFactory | undefined
async function getZxcvbn() {
  if (!zxcvbn) {
    const { dictionary: commonDictionary, adjacencyGraphs } = await import('@zxcvbn-ts/language-common')
    const { dictionary: enDictionary, translations } = await import('@zxcvbn-ts/language-en')
    zxcvbn ??= new ZxcvbnFactory({
      dictionary: {
        ...commonDictionary,
        ...enDictionary,
      },
      graphs: adjacencyGraphs,
      translations,
    })
  }
  return zxcvbn
}

async function scorePassword(password: string) {
  const factory = await getZxcvbn()
  const mainScore = factory.check(password, customDomainWords)
  const harshScore = factory.check(password.slice(3), customDomainWords)
  mainScore.score = Math.min(mainScore.score, harshScore.score) as ZxcvbnResult['score']
  return mainScore
}

const DEFAULT_RESULT: PasswordFeedback = {
  score: 0,
  error: '',
  feedback: { warning: '', suggestions: [] },
  scoredPassword: '',
}

export function usePasswordStrength(password: string): PasswordFeedback {
  const [result, setResult] = useState<PasswordFeedback>({
    ...DEFAULT_RESULT,
  })

  // Derived state: if password has changed but not yet scored, return defaults
  // This avoids flashing stale data or invalid empty states
  const effectiveResult = password === result.scoredPassword ? result : DEFAULT_RESULT

  useEffect(() => {
    let cancelled = false

    // Only score if there is a password and it's different from what we last scored
    if (password && password !== result.scoredPassword) {
      scorePassword(password).then(passwordStrength => {
        if (cancelled) return

        let error = ''
        if (password.length < MIN_PASSWORD_LENGTH) {
          error = `Please use a password that is at least ${MIN_PASSWORD_LENGTH} characters long`
        } else if (passwordStrength.feedback.warning) {
          error = passwordStrength.feedback.warning
        } else if (passwordStrength.score < MIN_PASSWORD_STRENGTH) {
          error = 'Please choose a stronger password'
        }

        setResult({
          score: Math.max(passwordStrength.score, 1),
          feedback: passwordStrength.feedback,
          error,
          scoredPassword: password,
        })
      })
    }

    return () => {
      cancelled = true
    }
  }, [password, result.scoredPassword])

  return effectiveResult
}
