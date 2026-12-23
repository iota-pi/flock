import { isPageInPlaceOfFile } from 'src/utils/builtAssets'
import { createLogger } from 'src/utils/logger'
import { handleClientOutdated } from './vault/clientOutdated'

const log = createLogger('brokenBuild')

/*
 * The migration app uses this too, so it must not import the store (or appUpdate.ts, which does).
 * Each app passes in how it applies an update.
 */

/**
 * How long the site may take to answer before it counts as unreachable. It's shorter than the sync
 * worker's second retry delay, so a worker that recovers by itself isn't followed by a late reload.
 */
export const SITE_CHECK_TIMEOUT_MS = 4000

export interface RecoveryOptions {
  showWarning: (message: string) => void
  /** Lets an installing service worker take over and reload the page */
  applyUpdate: () => void
}

/** Whether an error says a lazily loaded script couldn't be loaded */
export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ''
  return (
    message.includes('dynamically imported module') ||
    message.includes('Failed to load module script') ||
    message.includes('Loading chunk')
  )
}

/**
 * Deletes cached copies of files that are really the app shell, which the service worker would
 * otherwise keep serving. Returns how many it deleted.
 */
export async function purgePagesCachedAsFiles(): Promise<number> {
  if (typeof caches === 'undefined') return 0
  let purged = 0
  for (const name of await caches.keys()) {
    const cache = await caches.open(name)
    for (const request of await cache.keys()) {
      const response = await cache.match(request)
      if (response && isPageInPlaceOfFile(request.url, response)) {
        await cache.delete(request)
        purged += 1
      }
    }
  }
  return purged
}

/**
 * Recovers from a script that failed to load, which means this build's files are gone from both
 * the server and the service worker's cache (or cached broken). Reloading alone can bring back
 * the same build, so this clears out broken copies, then takes the newest version: the service
 * worker's update if there is one, or a reload, which now fetches the missing files from the server.
 */
export async function recoverFromChunkLoadError(options: RecoveryOptions): Promise<void> {
  try {
    const purged = await purgePagesCachedAsFiles()
    if (purged > 0) {
      log.warn(`Removed ${purged} cached files that were really the app shell`)
    }
  } catch (error) {
    log.warn('Could not check the cache for broken files', error)
  }
  await handleClientOutdated(options)
}

/** Whether the site answers at all, which `navigator.onLine` can't tell. The service worker only answers GETs. */
async function isSiteReachable(): Promise<boolean> {
  try {
    await fetch('/', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(SITE_CHECK_TIMEOUT_MS) })
    return true
  } catch {
    return false
  }
}

/**
 * Recovers from a sync worker whose script keeps failing to load, as for any other script. Reloading
 * locks the vault, and with no connection it could fetch nothing new, so if the site doesn't answer this
 * leaves it to the next failed retry.
 */
export async function recoverFromWorkerLoadFailure(options: RecoveryOptions): Promise<void> {
  if (!await isSiteReachable()) {
    log.warn('The sync worker failed to load, and the site could not be reached')
    return
  }
  log.warn('The sync worker failed to load; updating')
  await recoverFromChunkLoadError(options)
}
