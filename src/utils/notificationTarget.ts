const MIGRATE_PATH = /^\/migrate(\/|$)/

/**
 * Whether the user is looking at this window and it can show a reminder itself, in place of a
 * notification. The migration app can't.
 */
export function canShowReminderInApp(
  { focused, url, visibilityState }: Pick<WindowClient, 'focused' | 'url' | 'visibilityState'>,
): boolean {
  return focused && visibilityState === 'visible' && !MIGRATE_PATH.test(new URL(url).pathname)
}

/**
 * The in-app path a push notification may open, from the `url` in its payload. Push payloads come
 * from the server, which mustn't be able to send the user anywhere but this app: anything that
 * isn't a path on this origin (or names the migration app, a separate page) opens the home page.
 */
export function getNotificationTarget(url: unknown, origin: string): string {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return '/'
  let parsed: URL
  try {
    parsed = new URL(url, origin)
  } catch {
    return '/'
  }
  if (parsed.origin !== origin || MIGRATE_PATH.test(parsed.pathname)) return '/'
  return parsed.pathname + parsed.search + parsed.hash
}
