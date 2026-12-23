/*
 * Updates the production build from one version to another in a real browser, with its real service
 * worker, to check what src/app/appUpdate.ts decides. Its unit tests use fake service workers.
 *
 * This doesn't use Cypress, which shows the app in a frame inside its own page on the same origin. The
 * service worker counts Cypress's page and frames as Flock windows too, and since they never say they have
 * nothing to lose (src/app/idleWindows.ts), the app would never update itself.
 */
import { chromium, type Browser, type BrowserContext } from 'playwright-core'
import { openInstalledApp, type AppWindow } from './appWindow'
import { makeVersion, readBuild } from './builds'
import { startSiteServer, type SiteServer } from './siteServer'

const base = readBuild('dist/app')
const versionA = makeVersion(base, 'a')
const versionB = makeVersion(base, 'b')
const versionC = makeVersion(base, 'c')

/** Longer than a page takes to decide to update itself (it waits up to a second to count windows) */
const SETTLE_MS = 1500
const OVER_A_MINUTE_MS = 61_000

let browser: Browser
let site: SiteServer
let context: BrowserContext

beforeAll(async () => {
  browser = await chromium.launch({
    // The installed Chrome, as for Cypress, rather than one to download
    channel: 'chrome',
    // The app must only ever reach the test's own server
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
  })
})

afterAll(async () => {
  await browser?.close()
})

beforeEach(async () => {
  site = await startSiteServer(versionA)
  // A separate profile for each test, with no service worker, caches or storage
  context = await browser.newContext()
  // Shorter than the test's own timeout, so that a failure says what was being waited for
  context.setDefaultTimeout(15_000)
})

afterEach(async () => {
  await context?.close()
  await site?.close()
})

const offer = (app: AppWindow) => app.page.getByText('A new version of Flock is ready.')
const button = (app: AppWindow, name: string) => app.page.getByRole('button', { name, exact: true })

/** Checks that the script only this version has came with its page */
async function expectOwnFileLoaded(app: AppWindow, version: string) {
  await expect.poll(() => app.page.locator('html').getAttribute('data-loaded-version')).toBe(version)
}

async function expectUpdatesTo(app: AppWindow, version: string) {
  await expect.poll(app.version).toBe(version)
  await app.page.locator('#current-password').waitFor()
  await expectOwnFileLoaded(app, version)
  expect(await app.isSameLoad()).toBe(false)
}

async function expectStaysOn(app: AppWindow, version: string) {
  await app.page.waitForTimeout(SETTLE_MS)
  expect(await app.isSameLoad()).toBe(true)
  expect(await app.version()).toBe(version)
}

describe('updating to a new version', () => {
  it('updates an untouched login page by itself', async () => {
    const app = await openInstalledApp(context, site.url)
    expect(await app.version()).toBe(versionA.version)

    site.deploy(versionB)
    await app.reconnect()

    await expectUpdatesTo(app, versionB.version)
  })

  it('updates by itself when the app is opened after a deploy', async () => {
    const app = await openInstalledApp(context, site.url)

    site.deploy(versionB)
    // Not waiting for the page to finish loading, as the update may reload it before then
    await app.page.reload({ waitUntil: 'commit' })

    await expectUpdatesTo(app, versionB.version)
  })

  it('updates a login page by itself if only the account ID is filled in', async () => {
    const app = await openInstalledApp(context, site.url)
    await app.page.locator('#username').click()
    await app.page.keyboard.type('some-account')

    site.deploy(versionB)
    await app.reconnect()

    await expectUpdatesTo(app, versionB.version)
  })

  it('offers the update instead once a password is typed, and applies it when asked', async () => {
    const app = await openInstalledApp(context, site.url)
    await app.page.locator('#current-password').click()
    await app.page.keyboard.type('secret')

    site.deploy(versionB)
    await app.reconnect()

    await offer(app).waitFor()
    await expectStaysOn(app, versionA.version)
    expect(await app.page.locator('#current-password').inputValue()).toBe('secret')

    await button(app, 'Update').click()
    await expectUpdatesTo(app, versionB.version)
  })

  it('offers a later version after "Not now", even if the first came over a minute after loading', async () => {
    const app = await openInstalledApp(context, site.url)
    await app.page.locator('#current-password').click()
    await app.page.keyboard.type('secret')
    // Workbox stops looking for versions after the first one it finds this late
    await app.moveClockOn(OVER_A_MINUTE_MS)

    site.deploy(versionB)
    await app.reconnect()
    await offer(app).waitFor()
    await button(app, 'Not now').click()
    await offer(app).waitFor({ state: 'detached' })

    site.deploy(versionC)
    await app.reconnect()
    await offer(app).waitFor()
    await expectStaysOn(app, versionA.version)

    await button(app, 'Update').click()
    await expectUpdatesTo(app, versionC.version)
  })

  it('carries on after a version that fails to install, and offers the next one', async () => {
    const app = await openInstalledApp(context, site.url)
    await app.page.locator('#current-password').click()
    await app.page.keyboard.type('secret')

    // As in the middle of a deploy, when the page has reached the server but not all its files have
    site.deploy(versionB, { missing: [versionB.ownFile] })
    await app.reconnect()
    await expect.poll(site.notFound).toContain(versionB.ownFile)
    await expectStaysOn(app, versionA.version)
    expect(await offer(app).count()).toBe(0)
    expect(await app.page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration()
      return Boolean(registration?.installing ?? registration?.waiting)
    })).toBe(false)

    // The old version still loads, though the server no longer has its files
    await app.page.reload()
    await app.page.locator('#current-password').click()
    expect(await app.version()).toBe(versionA.version)
    await expectOwnFileLoaded(app, versionA.version)
    await app.page.keyboard.type('secret')
    await app.markLoad()

    site.deploy(versionC)
    await app.reconnect()
    await offer(app).waitFor()
    await expectStaysOn(app, versionA.version)
  })
})
