const LAST_RELOAD_KEY = 'flock-client-outdated-reload'
// Stops a reload loop if the server wants a newer build than the one being served
const MIN_RELOAD_INTERVAL_MS = 5 * 60 * 1000

export const CLIENT_OUTDATED_WARNING = (
  'This version of Flock is out of date. To update it, close every Flock tab and window, then open Flock again.'
)

/** Passed in by each app, as the migration app uses this too and must not import the store */
export interface ClientOutdatedOptions {
  showWarning: (message: string) => void
  /** Lets an installing service worker take over and reload the page */
  applyUpdate: () => void
  /** Reloads the page, locking the vault first if it's open */
  reload: () => void
}

let isHandling = false

function readLastReload(): number {
  try {
    return Number(sessionStorage.getItem(LAST_RELOAD_KEY)) || 0
  } catch {
    return 0
  }
}

function writeLastReload(time: number): void {
  try {
    sessionStorage.setItem(LAST_RELOAD_KEY, String(time))
  } catch {
    // Without session storage, the reload interval can't be enforced across reloads
  }
}

/**
 * This build can't carry on: the server turned away a write because it's too old, or one of its
 * scripts is gone (src/app/brokenBuild.ts). Fetches the new service worker and
 * calls `applyUpdate`, which should let it take over (reloading the page) as soon as it is
 * installed. If no new version turns up, reloads anyway, but at most once every few minutes; after
 * that, asks the user to close Flock, which lets a waiting version take over (a reload doesn't).
 */
export async function handleClientOutdated(
  { now = Date.now, showWarning, applyUpdate, reload }: ClientOutdatedOptions & { now?: () => number },
): Promise<void> {
  if (isHandling) return
  isHandling = true
  try {
    if (now() - readLastReload() < MIN_RELOAD_INTERVAL_MS) {
      showWarning(CLIENT_OUTDATED_WARNING)
      return
    }
    writeLastReload(now())

    const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined)
    await registration?.update().catch(() => undefined)
    if (registration?.installing || registration?.waiting) {
      applyUpdate()
      return
    }
    reload()
  } finally {
    isHandling = false
  }
}
