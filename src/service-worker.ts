/// <reference lib="webworker" />
import { ExpirationPlugin } from 'workbox-expiration'
import { addPlugins, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst, NetworkOnly } from 'workbox-strategies'
import { isPageInPlaceOfFile } from './utils/builtAssets'
import { getNotificationTarget } from './utils/notificationTarget'

declare const self: ServiceWorkerGlobalScope

/**
 * Tells open pages which file stopped this version installing, for them to report
 * (src/app/updateFailures.ts). There's no status if the connection failed.
 */
async function announcePrecacheFailure(request: Request, status?: number): Promise<void> {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const client of windows) {
    client.postMessage({ type: 'PRECACHE_FAILED', file: new URL(request.url).pathname, status })
  }
}

// A file missing from the server (say, mid-deploy) is answered with the app shell and status 200,
// which Workbox would precache as the file, breaking this version for good. Refusing it fails the
// install, and the browser tries again at its next update check.
addPlugins([{
  // Content-hashed files are otherwise fetched through the HTTP cache, which may hold such a page
  // under the file's name (the site marks everything under /assets/ immutable)
  requestWillFetch: async ({ request, event }) => (
    event?.type === 'install' && request.mode !== 'navigate' ? new Request(request, { cache: 'reload' }) : request
  ),
  cacheWillUpdate: async ({ request, response, event }) => {
    if (response.status < 400 && !isPageInPlaceOfFile(request.url, response)) return response
    if (event?.type === 'install') await announcePrecacheFailure(request, response.status)
    return null
  },
  fetchDidFail: async ({ request, event }) => {
    if (event.type === 'install') await announcePrecacheFailure(request)
  },
}])

precacheAndRoute(self.__WB_MANIFEST)

const MIGRATE_PATH = /^\/migrate(\/|$)/

// Serve the app shell for client-side routes (e.g. /people) so reloads and deep links work offline
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html'), {
  denylist: [MIGRATE_PATH],
}))

const MIGRATE_OFFLINE_PAGE = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Flock</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
        box-sizing: border-box; background: #202020; color: #fff; font-family: system-ui, sans-serif; }
      main { max-width: 420px; text-align: center; line-height: 1.5; }
      button { margin-top: 16px; padding: 8px 20px; border: 0; border-radius: 4px; background: #00796b;
        color: #fff; font: inherit; cursor: pointer; }
    </style>
  </head>
  <body>
    <main>
      <h1>You're offline</h1>
      <p>Flock needs to update your data, and that needs an internet connection. Connect and try again.</p>
      <button onclick="location.reload()">Try again</button>
    </main>
  </body>
</html>`

// The migration app isn't precached (only devices with old data need it), and it needs the server
// anyway, so offline it gets a page that says so
registerRoute(
  ({ request, url }) => request.mode === 'navigate' && MIGRATE_PATH.test(url.pathname),
  new NetworkOnly({
    plugins: [{
      handlerDidError: async () => new Response(MIGRATE_OFFLINE_PAGE, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    }],
  }),
)

// Built assets left out of the precache (the migration app and the password-strength dictionaries)
// are cached when first used. Their names are content hashed, so a cached copy never goes stale.
registerRoute(
  ({ url }) => url.origin === self.location.origin && url.pathname.startsWith('/assets/'),
  new CacheFirst({
    cacheName: 'lazy-assets',
    plugins: [
      {
        // A missing file is answered with the app shell, which mustn't be cached as the asset
        cacheWillUpdate: async ({ request, response }) => (
          response.ok && !isPageInPlaceOfFile(request.url, response) ? response : null
        ),
      },
      new ExpirationPlugin({ maxEntries: 20, purgeOnQuotaError: true }),
    ],
  }),
)

// The notification's text, icon and tag are fixed here rather than taken from the push. Anyone who
// could send pushes (say, with the server's VAPID key) could otherwise show their own words in Flock's
// name. The payload may only choose which page of the app to open.
const NOTIFICATION_TITLE = 'Prayer reminder'
const NOTIFICATION_BODY = 'Time to pray for your flock.'
const NOTIFICATION_ICON = '/android-chrome-192x192.png'
const NOTIFICATION_BADGE = '/badge-96x96.png'
const NOTIFICATION_TAG = 'prayer-reminder'

function readPushUrl(data: PushMessageData | null): unknown {
  try {
    return (data?.json() as { url?: unknown } | null)?.url
  } catch {
    return undefined
  }
}

self.addEventListener('push', event => {
  const url = getNotificationTarget(readPushUrl(event.data), self.location.origin)

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        includeUncontrolled: true,
        type: 'window',
      })

      const hasVisibleFocusedClient = clientList.some(client => {
        const focused = 'focused' in client ? Boolean(client.focused) : true
        return client.visibilityState === 'visible' && focused
      })

      if (hasVisibleFocusedClient) {
        for (const client of clientList) {
          client.postMessage({
            type: 'PASSIVE_PUSH_NOTIFICATION',
            payload: { title: NOTIFICATION_TITLE, body: NOTIFICATION_BODY, url },
          })
        }
        return
      }

      await self.registration.showNotification(NOTIFICATION_TITLE, {
        body: NOTIFICATION_BODY,
        icon: new URL(NOTIFICATION_ICON, self.location.origin).href,
        badge: new URL(NOTIFICATION_BADGE, self.location.origin).href,
        tag: NOTIFICATION_TAG,
        data: { url },
      })
    })(),
  )
})

self.addEventListener('notificationclick', event => {
  event.notification.close()

  // Checked again in case the notification came from an older version of this worker
  const targetUrl = getNotificationTarget((event.notification.data as { url?: unknown } | undefined)?.url, self.location.origin)
  const absoluteUrl = new URL(targetUrl, self.location.origin).href

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        includeUncontrolled: true,
        type: 'window',
      })

      // The migration app doesn't handle the navigate message
      const matchingClient = clientList.find(client => (
        'focus' in client && !new URL(client.url).pathname.startsWith('/migrate')
      ))

      if (matchingClient) {
        await matchingClient.focus()
        // The app routes itself. A full navigation (client.navigate) would reload it and lock the vault.
        matchingClient.postMessage({
          type: 'NOTIFICATION_CLICK_NAVIGATE',
          url: targetUrl,
        })
        return
      }

      await self.clients.openWindow(absoluteUrl)
    })(),
  )
})

self.addEventListener('message', event => {
  // Sent by the page (registerSW's updateSW) when it is ready for this version to take over
  if (event.data?.type === 'SKIP_WAITING') {
    void self.skipWaiting()
    return
  }

  // Asked of the waiting version by an untouched page, which applies the update straight away if no other
  // window has anything to lose, since taking over reloads every window (src/app/appUpdate.ts)
  if (event.data?.type === 'COUNT_WINDOWS') {
    event.waitUntil(
      (async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        event.ports[0]?.postMessage({ windows: windows.length })
      })(),
    )
    return
  }

  if (event.data?.type === 'CLEAR_REMINDER_NOTIFICATIONS') {
    event.waitUntil(
      (async () => {
        const notifications = await self.registration.getNotifications()
        for (const notification of notifications) {
          if (!notification.tag || notification.tag.startsWith('prayer-reminder')) {
            notification.close()
          }
        }
      })(),
    )
  }
})
