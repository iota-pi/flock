import { delay, isAbortError } from './abort'

export interface JitterOptions {
  /** Proportion of the delay to use as the jitter window */
  factor: number
  /** Widest the jitter window may be */
  maxJitterMs: number
  /** Returns [0, 1) */
  randomFn: () => number
}

/** Moves a delay by up to half the jitter window either way */
export function applyJitter(delayMs: number, { factor, maxJitterMs, randomFn }: JitterOptions): number {
  const jitterWindow = Math.min(maxJitterMs, Math.floor(delayMs * factor))
  if (jitterWindow <= 0) return delayMs

  const offset = Math.floor(randomFn() * (jitterWindow + 1)) - Math.floor(jitterWindow / 2)
  return Math.max(0, delayMs + offset)
}

export interface ExecuteWithRetryOptions {
  /** Waits between attempts, so there is one more attempt than delays */
  delays: readonly number[]
  /** Whether to try again after an error. Not asked about an abort or the last attempt's error. */
  shouldRetry: (error: unknown) => boolean
  /** Called before the wait for the next attempt, with the number of the attempt that failed */
  onRetry: (error: unknown, attempt: number) => void
}

/** Runs an operation, trying again after each delay until it succeeds. Throws the last error. */
export async function executeWithRetry<T>(
  operation: () => Promise<T>,
  { delays, shouldRetry, onRetry }: ExecuteWithRetryOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (isAbortError(error) || attempt > delays.length || !shouldRetry(error)) throw error
      onRetry(error, attempt)
      await delay(delays[attempt - 1])
    }
  }
}
