import type { BrowserContext, Page } from 'playwright-core'

declare global {
  interface Window {
    /** Set on a page to notice when it has been replaced by a reload */
    sameLoad?: boolean
    moveClockOn?: (ms: number) => void
  }
}

/** One window of the app. A context's windows share a service worker, as a browser profile's do. */
export type AppWindow = {
  page: Page,
  /** Which version's page is showing */
  version: () => Promise<string | null>,
  /** Whether it is still the page it was when it opened (or last had `markLoad` called) */
  isSameLoad: () => Promise<boolean>,
  markLoad: () => Promise<void>,
  /**
   * Makes the page look for a new version now, as it does when the connection comes back. An open page
   * otherwise looks every half hour.
   */
  reconnect: () => Promise<void>,
  /**
   * Moves the page's performance.now() on. Workbox compares it with when the page registered its
   * service worker, and treats versions found over a minute later differently.
   */
  moveClockOn: (ms: number) => Promise<void>,
}

/** Opens the login page as someone who has used the app before: with its service worker in control */
export async function openInstalledApp(context: BrowserContext, url: string): Promise<AppWindow> {
  const app = await openWindow(context, url)
  await app.page.evaluate(async () => { await navigator.serviceWorker.ready })
  // A page's first service worker only takes control of the next load
  await app.page.reload()
  await waitForLoginPage(app.page)
  if (!await app.page.evaluate(() => Boolean(navigator.serviceWorker.controller))) {
    throw new Error('The service worker did not take control of the page')
  }
  await app.markLoad()
  return app
}

export async function openWindow(context: BrowserContext, url: string): Promise<AppWindow> {
  const page = await context.newPage()
  page.on('pageerror', error => console.error('Uncaught error in the page:', error))
  await page.addInitScript(() => {
    const now = performance.now.bind(performance)
    let offset = 0
    performance.now = () => now() + offset
    window.moveClockOn = ms => { offset += ms }
  })
  await page.goto(`${url}/login`)
  await waitForLoginPage(page)

  return {
    page,
    // A locator waits out a reload that evaluating a script would fail in the middle of
    version: () => page.locator('meta[name="app-version"]').getAttribute('content'),
    isSameLoad: () => page.evaluate(() => window.sameLoad === true),
    markLoad: () => page.evaluate(() => { window.sameLoad = true }),
    async reconnect() {
      await context.setOffline(true)
      await context.setOffline(false)
    },
    moveClockOn: ms => page.evaluate(by => window.moveClockOn!(by), ms),
  }
}

async function waitForLoginPage(page: Page): Promise<void> {
  await page.locator('#current-password').waitFor()
}
