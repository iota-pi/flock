import { createLogger } from 'src/utils/logger'

const log = createLogger('idleWindows')

/**
 * A Web Lock that every window with nothing to lose holds, shared, so another window can tell that
 * reloading it is harmless. A window says nothing when it's busy, running an older build, or the
 * migration app, so all of those count as having something to lose.
 */
export const IDLE_WINDOW_LOCK = 'flock-idle-window'

type IdleHold = { release: () => void, granted: Promise<void> }

let currentHold: IdleHold | null = null

/** Whether this browser can say which Web Locks are held */
export function canQueryLocks(): boolean {
  return (
    typeof navigator !== 'undefined'
    && typeof navigator.locks?.request === 'function'
    && typeof navigator.locks.query === 'function'
  )
}

/** Tells other windows whether reloading this one would lose anything */
export function setWindowIdle(idle: boolean): void {
  if (idle === Boolean(currentHold)) return
  if (!idle) {
    currentHold?.release()
    currentHold = null
    return
  }
  if (!canQueryLocks()) return
  const hold = Promise.withResolvers<void>()
  const granted = Promise.withResolvers<void>()
  currentHold = { release: hold.resolve, granted: granted.promise }
  navigator.locks.request(IDLE_WINDOW_LOCK, { mode: 'shared' }, () => {
    granted.resolve()
    return hold.promise
  }).catch(error => {
    log.warn('Could not mark this window as idle', error)
    granted.resolve()
  })
}

/** How many windows, including this one if it's idle, have nothing to lose. 0 if that can't be known. */
export async function countIdleWindows(): Promise<number> {
  if (!canQueryLocks()) return 0
  await currentHold?.granted
  try {
    const { held = [] } = await navigator.locks.query()
    // A window that was briefly busy may hold it twice until its old hold is let go
    const clients = held.filter(lock => lock.name === IDLE_WINDOW_LOCK).map(lock => lock.clientId)
    return new Set(clients.filter(Boolean)).size
  } catch (error) {
    log.warn('Could not count the idle windows', error)
    return 0
  }
}
