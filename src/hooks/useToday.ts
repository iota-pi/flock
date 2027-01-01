import { useSyncExternalStore } from 'react'
import { getStartOfDay } from '../utils'

const CHECK_INTERVAL_MS = 1000

// Shared state for all subscribers
let currentToday = getStartOfDay()
const listeners = new Set<() => void>()

function notifyListeners() {
  listeners.forEach(listener => listener())
}

/** Returns whether the day had changed */
function refreshToday(): boolean {
  const now = getStartOfDay()
  if (now.getTime() === currentToday.getTime()) return false

  currentToday = now
  return true
}

function subscribe(callback: () => void): () => void {
  // Start the interval when first subscriber connects
  if (listeners.size === 0) {
    // The day may have changed while nothing was subscribed. React reads the snapshot again after
    // subscribing, so the new subscriber renders with the right day.
    refreshToday()
    startInterval()
  }
  listeners.add(callback)

  return () => {
    listeners.delete(callback)
    // Stop the interval when last subscriber disconnects
    if (listeners.size === 0) {
      stopInterval()
    }
  }
}

function getSnapshot(): Date {
  return currentToday
}

let intervalId: ReturnType<typeof setInterval> | null = null

function startInterval() {
  if (intervalId !== null) return

  intervalId = setInterval(() => {
    if (refreshToday()) {
      notifyListeners()
    }
  }, CHECK_INTERVAL_MS)
}

function stopInterval() {
  if (intervalId !== null) {
    clearInterval(intervalId)
    intervalId = null
  }
}

/**
 * Returns the current date (at midnight) and updates automatically when the day changes.
 * All uses of this hook share a single interval timer.
 */
export function useToday(): Date {
  return useSyncExternalStore(subscribe, getSnapshot)
}

// Export internals for testing
export const __test__ = {
  subscribe,
  getSnapshot,
  reset: () => {
    stopInterval()
    listeners.clear()
    currentToday = getStartOfDay()
  },
  getListenerCount: () => listeners.size,
}
