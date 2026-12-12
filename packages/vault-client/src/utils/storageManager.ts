import { isQuotaError } from './storageQuota'
import { createLogger } from './logger'

const log = createLogger('storageManager')

type QuotaExceededListener = (message: string) => void

const listeners = new Set<QuotaExceededListener>()
let lastReportedTime = 0
const REPORT_THROTTLE_MS = 10000 // 10 seconds
const QUOTA_EXCEEDED_MESSAGE =
  'Storage quota exceeded. Changes cannot be saved or synchronized, risking data loss. Please free up space and check your connection to sync.'

export function registerQuotaReporter(reporter: QuotaExceededListener): () => void {
  listeners.add(reporter)
  return () => {
    listeners.delete(reporter)
  }
}

function reportQuotaExceeded(): void {
  const now = Date.now()
  if (now - lastReportedTime < REPORT_THROTTLE_MS) {
    return
  }
  lastReportedTime = now
  for (const listener of listeners) {
    try {
      listener(QUOTA_EXCEEDED_MESSAGE)
    } catch (err) {
      log.error('Error in quota listener:', err)
    }
  }
}

export function resetQuotaExceededStatus(): void {
  lastReportedTime = 0
}

/** Runs a storage operation and reports a quota error centrally before rethrowing it */
export async function runStorageOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (isQuotaError(error)) {
      reportQuotaExceeded()
    }
    throw error
  }
}
