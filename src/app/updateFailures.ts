import * as Sentry from '@sentry/react'
import { isPageInPlaceOfFile } from 'src/utils/builtAssets'
import { createLogger } from 'src/utils/logger'
import { scrubText } from 'src/utils/telemetryScrub'

const log = createLogger('updateFailures')

/*
 * Reports updates that fail, as a bad release could otherwise leave people on an old version without
 * anyone knowing. Being offline, or on a connection that drops, isn't a fault, so each failure is
 * only reported if the server was at fault, or can be reached and the connection isn't to blame.
 *
 * The messages are fixed text, which the filters in sentry.ts don't match. The browser's own wording,
 * which they could, goes in `extra`.
 */

const SERVICE_WORKER_URL = '/service-worker.js'
const SITE_CHECK_TIMEOUT_MS = 10_000
/**
 * How many installs in a row must fail for no known reason before that's reported. One can be a
 * connection that dropped partway through a file, or a full disk.
 */
export const UNEXPLAINED_INSTALL_FAILURES = 3
/** What `register` rejects with when the browser won't allow service workers, such as in a private window */
const REFUSED_BY_BROWSER = new Set(['SecurityError', 'NotSupportedError', 'InvalidStateError', 'AbortError'])

/** Sent by an installing service worker. There's no status if the file couldn't be fetched at all. */
type PrecacheFailure = { file: string, status?: number }

let precacheFailure: PrecacheFailure | undefined
let lastFailedWorker: ServiceWorker | undefined
let unexplainedFailures = 0
const reported = new Set<string>()

type FailureKind = 'registration' | 'install' | 'takeover'

function report(kind: FailureKind, message: string, extra: Record<string, unknown>, key = ''): void {
  const id = `${kind} ${key}`
  // The same version is tried again at every check
  if (reported.has(id)) return
  reported.add(id)
  Sentry.captureMessage(message, { level: 'error', tags: { appUpdateFailure: kind }, extra })
}

/** The service worker script as the server has it now, or undefined if it can't be reached */
async function fetchServedWorker(): Promise<Response | undefined> {
  if (!navigator.onLine) return undefined
  try {
    return await fetch(SERVICE_WORKER_URL, {
      method: 'HEAD',
      cache: 'no-store',
      signal: AbortSignal.timeout(SITE_CHECK_TIMEOUT_MS),
    })
  } catch {
    return undefined
  }
}

async function reportRegistrationFailure(error: unknown): Promise<void> {
  const served = await fetchServedWorker()
  if (!served) return
  const name = error instanceof Error || error instanceof DOMException ? error.name : typeof error
  const detail = error instanceof Error || error instanceof DOMException ? scrubText(error.message) : ''
  const isServed = served.ok && !isPageInPlaceOfFile(SERVICE_WORKER_URL, served)
  // With the script there, this is the browser's choice, or a download that failed and would work now
  if (isServed && (REFUSED_BY_BROWSER.has(name) || /fetch|load/i.test(detail))) return
  report('registration', 'The service worker could not be registered', {
    error: name,
    detail,
    status: served.status,
    contentType: served.headers.get('Content-Type'),
  })
}

/** Reports a service worker that couldn't be registered, unless that's down to the connection or browser */
export function handleRegistrationFailure(error: unknown): void {
  log.warn('Could not register the service worker', error)
  void reportRegistrationFailure(error)
}

/** Takes note of the file an installing service worker says it couldn't cache */
export function handlePrecacheFailureMessage({ data }: MessageEvent): void {
  if (data?.type !== 'PRECACHE_FAILED' || typeof data.file !== 'string') return
  precacheFailure = { file: data.file, status: typeof data.status === 'number' ? data.status : undefined }
}

async function reportInstallFailure(registration: ServiceWorkerRegistration): Promise<void> {
  const served = await fetchServedWorker()
  // Read after the check, by when the service worker's message has arrived
  const failure = precacheFailure
  precacheFailure = undefined
  if (!served || registration.installing || registration.waiting) return
  // Without one, this browser has no version to fall back on, so it can't open Flock offline
  const hasOldVersion = Boolean(registration.active)
  if (failure) {
    // Without a status the connection dropped, which says nothing about the release
    if (failure.status === undefined) return
    report('install', 'A new version failed to install', { ...failure, hasOldVersion }, failure.file)
    return
  }
  unexplainedFailures += 1
  if (unexplainedFailures < UNEXPLAINED_INSTALL_FAILURES) return
  report('install', 'A new version failed to install', { file: 'unknown', failures: unexplainedFailures, hasOldVersion })
}

/** Reports a version that failed to install, unless the connection is to blame or a newer one replaced it */
export function handleInstallFailure(worker: ServiceWorker, registration: ServiceWorkerRegistration): void {
  if (worker === lastFailedWorker) return
  lastFailedWorker = worker
  // A newer version is already on its way
  if (registration.installing || registration.waiting) return
  log.warn('A new version failed to install')
  void reportInstallFailure(registration)
}

export function handleInstallSuccess(): void {
  unexplainedFailures = 0
}

/** Reports a version that was told to take over but didn't, unless a newer one has replaced it */
export function reportTakeoverStalled(worker: ServiceWorker | null): void {
  if (worker?.state === 'redundant') return
  report('takeover', 'A new version did not take over in time', { workerState: worker?.state ?? 'unknown' })
}

/** Forgets what has been reported, for when updates stop being watched */
export function resetUpdateFailures(): void {
  precacheFailure = undefined
  lastFailedWorker = undefined
  unexplainedFailures = 0
  reported.clear()
}
