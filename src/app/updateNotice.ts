import { getAppRelease } from './appVersion'

const UPDATE_RECORD_KEY = 'flock-app-update'

/** What to tell the user about an update: that it happened, that it had to, or that it locked Flock too */
export type UpdateNotice = 'updated' | 'forced' | 'forcedLock'

/** The update a page is about to reload into, left for the page that replaces it */
interface UpdateRecord {
  /** The build that is being replaced */
  from: string
  notice: UpdateNotice
}

/** Records the update this page is reloading into. Call just before the reload, so nothing else picks it up. */
export function recordUpdate(notice: UpdateNotice): void {
  const from = getAppRelease()
  // The dev server has no versions to compare
  if (!from) return
  const record: UpdateRecord = { from, notice }
  try {
    sessionStorage.setItem(UPDATE_RECORD_KEY, JSON.stringify(record))
  } catch {
    // Without session storage, the update goes ahead without a message
  }
}

/**
 * What to say about the update that replaced the last page in this tab, if there was one and it really
 * changed the version. Forgets it, so it's only said once.
 */
export function takeUpdateNotice(): UpdateNotice | null {
  try {
    const stored = sessionStorage.getItem(UPDATE_RECORD_KEY)
    if (!stored) return null
    sessionStorage.removeItem(UPDATE_RECORD_KEY)
    const { from, notice } = JSON.parse(stored) as UpdateRecord
    const current = getAppRelease()
    return current && current !== from ? notice : null
  } catch {
    return null
  }
}
