import * as Sentry from '@sentry/react'
import { CLIENT_OUTDATED_MESSAGE } from '@vault/shared'
import env from '../env'
import { getAppRelease } from './appVersion'
import { scrubBreadcrumb, scrubEvent } from '../utils/telemetryScrub'

export const NETWORK_ERROR_MATCHERS: Array<string | RegExp> = [
  'Failed to fetch',
  'NetworkError when attempting to fetch resource',
  'The network connection was lost.',
  /Network error/i,
  /TRPCClientError: fetch failed/i,
]

export const BACKGROUND_SYNC_OR_TIMEOUT_MATCHERS: RegExp[] = [
  /timeout/i,
  /timed out/i,
  /background sync/i,
  /sync-vault/i,
]

export type SentryEventLike = {
  message?: string
  exception?: {
    values?: Array<{
      type?: string
      value?: string
    }>
  }
}

export function toErrorText(event: SentryEventLike): string {
  const message = event.message || ''
  const exceptionValues = event.exception?.values || []
  const exceptionText = exceptionValues
    .map(value => `${value.type || ''} ${value.value || ''}`.trim())
    .join(' ')

  return `${message} ${exceptionText}`.trim()
}

export function matchesAny(text: string, matchers: Array<string | RegExp>): boolean {
  return matchers.some(matcher => (
    typeof matcher === 'string'
      ? text.includes(matcher.toLowerCase())
      : matcher.test(text)
  ))
}

export function filterIgnoredEvents<T extends SentryEventLike>(event: T): T | null {
  const text = toErrorText(event).toLowerCase()
  if (!text) {
    return event
  }

  const isLikelyNetworkError = matchesAny(text, NETWORK_ERROR_MATCHERS)
  const isBackgroundSyncOrTimeout = matchesAny(text, BACKGROUND_SYNC_OR_TIMEOUT_MATCHERS)

  if (isLikelyNetworkError || isBackgroundSyncOrTimeout) {
    return null
  }

  return event
}

export type AppName = 'main' | 'migrate'

export interface AppSentryOptions {
  app: AppName
}

export type SentryInitOptions = Parameters<typeof Sentry.init>[0]

export function getAppSentryConfig({ app }: AppSentryOptions): SentryInitOptions {
  return {
    dsn: env.SENTRY_DSN,
    environment: env.ENVIRONMENT,
    release: getAppRelease(),
    tracesSampleRate: 0.0,
    ignoreErrors: [...NETWORK_ERROR_MATCHERS, CLIENT_OUTDATED_MESSAGE],
    initialScope: { tags: { app } },
    // Everything defaults to on: collect no user info (IP), cookies,
    // headers, bodies or query params
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
    beforeBreadcrumb(breadcrumb) {
      return scrubBreadcrumb(breadcrumb)
    },
    beforeSend(event) {
      const kept = filterIgnoredEvents(event)
      return kept && scrubEvent(kept)
    },
  }
}

export function initAppSentry(options: AppSentryOptions): void {
  Sentry.init(getAppSentryConfig(options))
}
