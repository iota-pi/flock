import type { RegisterSWOptions } from 'vite-plugin-pwa/types'
import { isAnyTabActive } from '@vault/client'
import { useAppStore } from '../state/store'
import { canQueryLocks, countIdleWindows, setWindowIdle } from './idleWindows'
import {
  handleInstallFailure,
  handleInstallSuccess,
  handlePrecacheFailureMessage,
  handleRegistrationFailure,
  reportTakeoverStalled,
  resetUpdateFailures,
} from './updateFailures'
import { recordUpdate, takeUpdateNotice, type UpdateNotice } from './updateNotice'
import { createLogger } from 'src/utils/logger'

const log = createLogger('appUpdate')

type RegisterSW = (options?: RegisterSWOptions) => (reloadPage?: boolean) => Promise<void>

export type AppUpdateOptions = {
  /** Locks the vault cleanly (stopping sync) before a logged-in tab reloads into the new version */
  lockBeforeReload?: () => Promise<void>
}

/*
 * Applying a new build reloads the page, which forgets the vault keys and locks the app. So a new
 * service worker only takes over when the user chooses to reload (the update snackbar), when this
 * build can no longer work (forceAppUpdate), or while the page is untouched and no other Flock
 * window has anything to lose, so the reload costs nothing. A page is untouched when it has just
 * loaded, and again when the vault locks (by hand, or automatically), until the user does something.
 * The login page also counts as untouched whenever its password field is empty, however the account ID was filled in: browsers and
 * password managers fire key events as they autofill, and a tap or a cancelled biometric prompt leaves
 * nothing to lose. Until then a session keeps running the build it started with, whose lazily loaded
 * chunks are still in the old service worker's precache.
 *
 * The new service worker takes over every tab at once, and each tab reloads (and locks) when it does.
 * So each window says when it has nothing to lose (idleWindows.ts): it's untouched, or displaced by
 * another tab, which has stopped its engine and covered it. Any window that doesn't say so, such as
 * the active one, one with a login or sign-up under way, an older build or the migration app, stops an
 * update from being applied by itself. Without Web Locks, so does any other window at all.
 *
 * For the same reason, a window that is locked or displaced doesn't offer the update while another
 * one is active (`appUpdateHeld`). A forced update still goes ahead from there, and the active window
 * locks before it reloads.
 *
 * The browser itself never swaps service workers on a reload while a page it controls stays open.
 * If the new one hasn't taken over after a while, the page carries on as it was and offers the update
 * again. That version is then left to the user, rather than tried again automatically.
 *
 * registerSW alone can miss versions: Workbox stops listening after the first one it finds more than a
 * minute after registering, and the plugin only reloads for versions it has reported. So this module
 * also watches the registration, and does the reloading, itself.
 *
 * A launch usually finds a new version partway through loading, after the page has checked for one
 * waiting. So at startup, and when the vault locks, the page also looks for a new version itself and
 * waits (briefly) for it to install, and the login page holds its biometric prompt until then, so one
 * launch (or lock) is enough to update.
 *
 * While an update is applied the page says so (AppUpdatingDialog), and the page that replaces it says
 * that Flock was updated (updateNotice.ts), if this page applied it.
 *
 * Registrations, installs and takeovers that fail are reported to Sentry (updateFailures.ts).
 */

export const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000
const LOCK_TIMEOUT_MS = 5_000
const WINDOW_COUNT_TIMEOUT_MS = 1_000
/** How often an inactive window with an update ready checks whether another one is still active */
export const HELD_UPDATE_CHECK_MS = 3_000
/** How long the login page holds its biometric prompt for the check that follows a launch or lock */
export const UNTOUCHED_UPDATE_WAIT_MS = 5_000
/** How long a new version has to take over before the page stops waiting for it */
export const TAKEOVER_TIMEOUT_MS = 10_000

let updateServiceWorker: ((reloadPage?: boolean) => Promise<void>) | null = null
let registration: ServiceWorkerRegistration | undefined
let lockBeforeReload: (() => Promise<void>) | undefined
let updatePending = false
let updateRequested = false
let forceUpdate = false
let applying = false
// Settles when `applying` goes back to false, which only happens if the new version didn't take over
let applyingSettled = Promise.withResolvers<void>()
let takeoverTimer: ReturnType<typeof setTimeout> | undefined
let reloading = false
// What the next page should say about the update this page is applying, if it is
let pendingNotice: UpdateNotice | null = null
// The version last reported, as both the plugin and our own watching can report the same one
let reportedWorker: ServiceWorker | null = null
// The version that last failed to take over, which is only tried again if the user asks
let stalledWorker: ServiceWorker | null = null
let loginsInProgress = 0
let lastUpdateCheck = 0
// Whether the user has done anything on this page since it loaded or locked, after which a reload
// would lose their work
let pageTouched = false
// Whether the login page is showing with nothing on it that a reload would lose
let loginPageIdle = false
let updateCheckSettled: Promise<void> = Promise.resolve()
// Bumped when updates stop being watched, so async work started before then gives up
let generation = 0
// Aborted at the same time, to remove event listeners
let stopController = new AbortController()

function getContainer(): ServiceWorkerContainer | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.serviceWorker
}

/** Whether this window has no engine of its own: it's locked, or another tab took the account over */
function isInactiveWindow(): boolean {
  const { loggedIn, displaced } = useAppStore.getState()
  return !loggedIn || displaced
}

/** Whether taking an update from this window would interrupt another one. If that can't be known, it isn't held. */
async function shouldHoldUpdate(): Promise<boolean> {
  return isInactiveWindow() && await isAnyTabActive() === true && isInactiveWindow()
}

/** Checks whether to offer a ready update here, now that something may have changed */
async function refreshUpdateHeld(): Promise<void> {
  const startedIn = generation
  const held = await shouldHoldUpdate()
  const { appUpdateHeld, setAppUpdateHeld } = useAppStore.getState()
  if (startedIn !== generation || held === appUpdateHeld) return
  setAppUpdateHeld(held)
  // The active window has gone, so there may be nothing left to stop the update
  if (!held) await applyWaitingUpdateIfUntouched()
}

function refreshUpdateHeldIfReady(): void {
  if (!updatePending || document.visibilityState !== 'visible') return
  refreshUpdateHeld().catch(error => log.error('Failed to check for an active window', error))
}

/** Shows that an update is ready, unless this window has to leave it to the active one */
function offerUpdate(): void {
  updatePending = true
  const { setAppUpdateHeld, setAppUpdateReady } = useAppStore.getState()
  // Held until the check says otherwise, so the prompt doesn't flash up and go away
  setAppUpdateHeld(isInactiveWindow() && canQueryLocks())
  setAppUpdateReady(true)
  refreshUpdateHeld().catch(error => log.error('Failed to check for an active window', error))
}

/** Whether nothing has been done or entered in this locked window that a reload would lose */
function isLockedAndUntouched(): boolean {
  return !useAppStore.getState().loggedIn && (!pageTouched || loginPageIdle) && loginsInProgress === 0
}

/** Keeps other windows told of whether this one has anything to lose */
function updateWindowIdle(): void {
  if (!updateServiceWorker) return
  const { loggedIn, displaced } = useAppStore.getState()
  setWindowIdle(isLockedAndUntouched() || (loggedIn && displaced && loginsInProgress === 0))
}

/** Locks the vault first if this page is logged in, but goes ahead if that fails or takes too long */
async function lockThen(action: () => void | Promise<void>): Promise<void> {
  if (useAppStore.getState().loggedIn && lockBeforeReload) {
    // Text fields save when they lose focus. Edits already under way must reach the worker before it stops.
    const focused = document.activeElement
    if (focused instanceof HTMLElement && focused !== document.body) {
      focused.blur()
      await new Promise(resolve => { setTimeout(resolve, 0) })
    }
    // A stuck shutdown mustn't block the update: the reload ends the session anyway
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      lockBeforeReload().catch(error => log.error('Failed to lock before updating', error)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, LOCK_TIMEOUT_MS) }),
    ])
    clearTimeout(timer)
  }
  await action()
}

/** Read before locking, as only a session that was open needs to be told why it was locked */
function getNotice(forced: boolean): UpdateNotice {
  if (!forced) return 'updated'
  return useAppStore.getState().loggedIn ? 'forcedLock' : 'forced'
}

function setApplying(value: boolean): void {
  applying = value
  useAppStore.getState().setUi({ appUpdateApplying: value })
}

function startApplying(): void {
  setApplying(true)
  pendingNotice = getNotice(forceUpdate)
  updatePending = false
  updateRequested = false
  useAppStore.getState().setAppUpdateReady(false)
}

/** Gives up on a version that never took over: the page is usable again, and offers the update again */
function handleTakeoverStalled(worker: ServiceWorker | null): void {
  log.warn('The new version did not take over in time')
  stalledWorker = worker
  setApplying(false)
  // Otherwise the next chance to apply the update would take it without being asked
  forceUpdate = false
  offerUpdate()
  applyingSettled.resolve()
  applyingSettled = Promise.withResolvers<void>()
}

/**
 * Waits for `worker` to take over, once it has been told to. The reload itself is `reloadIntoNewVersion`, which
 * also runs if the worker takes over after this has given up.
 */
function waitForTakeover(worker: ServiceWorker | null): void {
  if (reloading) return
  // A page that no service worker controls (after a hard reload) gets no controllerchange event
  worker?.addEventListener('statechange', () => {
    if (worker.state === 'activated') reloadIntoNewVersion()
  }, { signal: stopController.signal })
  clearTimeout(takeoverTimer)
  const startedAt = Date.now()
  takeoverTimer = setTimeout(() => {
    // A timer that fires very late means the device slept or froze the page, not that the version is stuck
    if (Date.now() - startedAt < TAKEOVER_TIMEOUT_MS * 2) reportTakeoverStalled(worker)
    handleTakeoverStalled(worker)
  }, TAKEOVER_TIMEOUT_MS)
}

/**
 * Reloads the page once, locking first if it's logged in. It's how a page moves to a version that has
 * just taken over, whichever window applied it.
 */
function reloadIntoNewVersion(): void {
  if (reloading) return
  reloading = true
  // The login page mustn't prompt for biometrics, nor the lock below look for updates
  setApplying(true)
  clearTimeout(takeoverTimer)
  void lockThen(() => {
    if (pendingNotice) recordUpdate(pendingNotice)
    window.location.reload()
  })
}

/**
 * Locks and reloads because this build can't carry on, when no new version is waiting to take over but
 * the server may have one.
 */
export function lockThenReload(): void {
  if (!applying) pendingNotice = getNotice(true)
  reloadIntoNewVersion()
}

/** Applies the update the user asked for, unless another window became active since it was offered */
async function applyUnlessHeld(): Promise<void> {
  const startedIn = generation
  const held = await shouldHoldUpdate()
  if (startedIn !== generation) return
  if (held) {
    updateRequested = false
    useAppStore.getState().setAppUpdateHeld(true)
    return
  }
  applyPendingUpdate({ activeWindowChecked: true })
}

function applyPendingUpdate({ activeWindowChecked = false } = {}): void {
  const update = updateServiceWorker
  if (!updatePending || !update || applying) return
  if (!forceUpdate) {
    // A reload in the middle of a login could interrupt it, so a requested update waits for it to finish
    if (!updateRequested || loginsInProgress > 0) return
    if (!activeWindowChecked && isInactiveWindow() && canQueryLocks()) {
      void applyUnlessHeld()
      return
    }
  }

  const startedIn = generation
  startApplying()
  void lockThen(async () => {
    const waiting = registration?.waiting ?? null
    if (startedIn === generation) waitForTakeover(waiting)
    await update(true)
  }).catch(error => log.error('Failed to apply the new version', error))
}

/** A new version is installed and waiting. `worker` is undefined if the plugin reported it before registering. */
function reportNewVersion(worker: ServiceWorker | null | undefined): void {
  // Reporting the same version again would bring back a prompt the user has put off
  if (worker && worker === reportedWorker) return
  reportedWorker = worker ?? null
  // If this one doesn't take over, the prompt comes back then
  if (applying) return
  offerUpdate()
  applyPendingUpdate()
  void applyWaitingUpdateIfUntouched().catch(error => log.error('Failed to apply the new version', error))
}

/** Offers every version that installs from now on, and any that is already installed or installing */
function watchRegistration(swRegistration: ServiceWorkerRegistration): void {
  const { signal } = stopController
  // The first version ever installed isn't an update
  const isUpdate = (worker: ServiceWorker) => Boolean(swRegistration.active) && swRegistration.active !== worker
  const watchInstall = (worker: ServiceWorker | null) => {
    let wasInstalling = worker?.state === 'installing'
    worker?.addEventListener('statechange', () => {
      if (worker.state === 'installed') {
        handleInstallSuccess()
        if (isUpdate(worker)) reportNewVersion(worker)
      }
      if (worker.state === 'redundant' && wasInstalling) handleInstallFailure(worker, swRegistration)
      wasInstalling = false
    }, { signal })
  }
  swRegistration.addEventListener('updatefound', () => watchInstall(swRegistration.installing), { signal })
  watchInstall(swRegistration.installing)
  if (swRegistration.waiting && isUpdate(swRegistration.waiting)) reportNewVersion(swRegistration.waiting)
}

/** Reloads when a new version takes over from the one controlling this page */
function watchController(container: ServiceWorkerContainer): void {
  let wasControlled = Boolean(container.controller)
  container.addEventListener('controllerchange', () => {
    // A page's first service worker replaces nothing
    if (wasControlled && container.controller) reloadIntoNewVersion()
    wasControlled = Boolean(container.controller)
  }, { signal: stopController.signal })
}

/** Asks the waiting service worker how many Flock windows are open. Builds before it don't answer. */
function countOpenWindows(worker: ServiceWorker): Promise<number | undefined> {
  return new Promise(resolve => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => resolve(undefined), WINDOW_COUNT_TIMEOUT_MS)
    channel.port1.onmessage = (event: MessageEvent<{ windows?: unknown }>) => {
      clearTimeout(timer)
      channel.port1.close()
      resolve(typeof event.data?.windows === 'number' ? event.data.windows : undefined)
    }
    worker.postMessage({ type: 'COUNT_WINDOWS' }, [channel.port2])
  })
}

/** Whether this is the only window, or all the others have said they have nothing to lose */
async function canReloadEveryWindow(worker: ServiceWorker): Promise<boolean> {
  const windows = await countOpenWindows(worker)
  if (windows === undefined || windows < 1) return false
  return windows === 1 || await countIdleWindows() >= windows
}

function markPageTouched(): void {
  pageTouched = true
  updateWindowIdle()
}

/** Resolves once `worker` has finished installing (or failed to), or after `ms` */
function waitForInstall(worker: ServiceWorker | null, ms: number): Promise<void> {
  if (!worker || worker.state !== 'installing') return Promise.resolve()
  const controller = new AbortController()
  return new Promise<void>(resolve => {
    controller.signal.addEventListener('abort', () => resolve())
    const timer = setTimeout(() => controller.abort(), ms)
    controller.signal.addEventListener('abort', () => clearTimeout(timer))
    worker.addEventListener('statechange', () => {
      if (worker.state !== 'installing') controller.abort()
    }, { signal: controller.signal })
  })
}

/**
 * Applies the waiting version straight away while this page is untouched and no other window has
 * anything to lose. The page is locked with nothing entered, so nothing is lost by reloading it.
 */
async function applyWaitingUpdateIfUntouched(): Promise<void> {
  const container = getContainer()
  // An uncontrolled page (the first visit, or a hard reload) has nothing waiting to take over from
  if (!container?.controller) return
  const startedIn = generation
  const isUntouched = () => (
    startedIn === generation
    && isLockedAndUntouched()
    && !applying
  )
  if (!isUntouched()) return

  const waiting = (await container.getRegistration())?.waiting
  if (!waiting || waiting === stalledWorker) return
  // Taking over would reload the other windows too, which nobody asked for
  if (!await canReloadEveryWindow(waiting)) return
  if (!isUntouched()) return

  log.info('Applying the new version while the page is untouched')
  startApplying()
  reportedWorker = waiting
  waitForTakeover(waiting)
  waiting.postMessage({ type: 'SKIP_WAITING' })
}

/**
 * Looks for a new version (at startup, or when the vault locks) and waits for it to install, so it
 * can be applied before the user starts using this page rather than at the next launch.
 */
async function checkAndApplyWhileUntouched(): Promise<void> {
  const container = getContainer()
  if (!container?.controller) return
  const swRegistration = await container.getRegistration()
  if (!swRegistration) return
  if (!swRegistration.waiting) {
    const deadline = Date.now() + UNTOUCHED_UPDATE_WAIT_MS
    lastUpdateCheck = Date.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      swRegistration.update().catch(() => undefined),
      new Promise<void>(resolve => { timer = setTimeout(resolve, UNTOUCHED_UPDATE_WAIT_MS) }),
    ])
    clearTimeout(timer)
    await waitForInstall(swRegistration.installing, Math.max(0, deadline - Date.now()))
  }
  await applyWaitingUpdateIfUntouched()
}

function startUntouchedUpdateCheck(): void {
  updateCheckSettled = checkAndApplyWhileUntouched().catch(error => log.error('Failed to check for a new version', error))
}

/**
 * Resolves once the check for a new version that follows a launch or lock has finished (or given up
 * waiting), for the login page to hold its biometric prompt until then. Await
 * `whenNotApplyingAppUpdate` afterwards, as the check may have applied one.
 */
export function whenUpdateCheckSettled(): Promise<void> {
  return updateCheckSettled
}

/**
 * The lock screen has nothing to lose until the user starts unlocking, so a locked page counts as
 * untouched again. Runs as the store changes, before the login page renders and waits on the check.
 */
function handleLoggedInChange(loggedIn: boolean, wasLoggedIn: boolean): void {
  if (!wasLoggedIn || loggedIn || applying) return
  pageTouched = false
  startUntouchedUpdateCheck()
}

function checkForAppUpdateWhenOnline(): void {
  if (document.visibilityState === 'visible') {
    void checkForAppUpdate()
  }
}

function checkForAppUpdateIfDue(): void {
  if (document.visibilityState === 'visible' && Date.now() - lastUpdateCheck >= UPDATE_CHECK_INTERVAL_MS) {
    void checkForAppUpdate()
  }
}

/**
 * Registers the service worker. Call once at startup with `registerSW` from `virtual:pwa-register`.
 * Returns a function that stops watching for updates and forgets any that are pending.
 */
export function registerAppUpdates(registerSW: RegisterSW, options: AppUpdateOptions = {}): () => void {
  lockBeforeReload = options.lockBeforeReload
  // The browser checks when the page loads, so a long-lived session is the one that needs checking
  lastUpdateCheck = Date.now()
  useAppStore.getState().setUi({ appUpdateNotice: takeUpdateNotice() })
  const startedIn = generation
  const container = getContainer()
  if (container) {
    watchController(container)
    container.addEventListener('message', handlePrecacheFailureMessage, { signal: stopController.signal })
  }
  updateServiceWorker = registerSW({
    onNeedRefresh() {
      if (startedIn === generation) reportNewVersion(registration?.waiting)
    },
    // The plugin would otherwise reload as well
    onNeedReload() {
      if (startedIn === generation) reloadIntoNewVersion()
    },
    onOfflineReady() {
      log.info('App is ready to work offline.')
    },
    onRegisteredSW(_url, swRegistration) {
      if (startedIn !== generation) return
      registration = swRegistration
      if (swRegistration) watchRegistration(swRegistration)
    },
    onRegisterError(error) {
      if (startedIn === generation) handleRegistrationFailure(error)
    },
  })

  pageTouched = false
  updateWindowIdle()
  window.addEventListener('pointerdown', markPageTouched, { capture: true })
  window.addEventListener('keydown', markPageTouched, { capture: true })
  startUntouchedUpdateCheck()
  const unsubscribeStore = useAppStore.subscribe((state, previous) => {
    handleLoggedInChange(state.loggedIn, previous.loggedIn)
    if (state.loggedIn !== previous.loggedIn || state.displaced !== previous.displaced) {
      updateWindowIdle()
      refreshUpdateHeldIfReady()
    }
  })

  // An installed app can stay open (or suspended in the background) for days without a page load
  document.addEventListener('visibilitychange', checkForAppUpdateIfDue)
  // A check that came due while offline would otherwise wait for the next interval
  window.addEventListener('online', checkForAppUpdateWhenOnline)
  const interval = setInterval(checkForAppUpdateIfDue, UPDATE_CHECK_INTERVAL_MS)
  // Nothing announces that the active window has closed or locked
  document.addEventListener('visibilitychange', refreshUpdateHeldIfReady)
  const heldInterval = setInterval(refreshUpdateHeldIfReady, HELD_UPDATE_CHECK_MS)

  return () => {
    unsubscribeStore()
    document.removeEventListener('visibilitychange', checkForAppUpdateIfDue)
    window.removeEventListener('online', checkForAppUpdateWhenOnline)
    window.removeEventListener('pointerdown', markPageTouched, { capture: true })
    window.removeEventListener('keydown', markPageTouched, { capture: true })
    document.removeEventListener('visibilitychange', refreshUpdateHeldIfReady)
    clearInterval(interval)
    clearInterval(heldInterval)
    setWindowIdle(false)
    useAppStore.getState().setAppUpdateHeld(false)
    generation += 1
    stopController.abort()
    stopController = new AbortController()
    resetUpdateFailures()
    clearTimeout(takeoverTimer)
    updateServiceWorker = null
    registration = undefined
    lockBeforeReload = undefined
    updatePending = false
    updateRequested = false
    forceUpdate = false
    setApplying(false)
    reloading = false
    pendingNotice = null
    reportedWorker = null
    stalledWorker = null
    applyingSettled.resolve()
    applyingSettled = Promise.withResolvers<void>()
    updateCheckSettled = Promise.resolve()
  }
}

/**
 * Applies a ready update now that the user has chosen to update. Every open tab reloads with it, which
 * locks any that are logged in.
 */
export function requestAppUpdate(): void {
  updateRequested = true
  applyPendingUpdate()
}

/** Whether this tab is reloading into a new version */
export function isApplyingAppUpdate(): boolean {
  return applying
}

/**
 * Resolves once this tab isn't reloading into a new version: straight away, or when a version being
 * applied fails to take over. Never resolves if the page reloads.
 */
export async function whenNotApplyingAppUpdate(): Promise<void> {
  while (applying) {
    await applyingSettled.promise
  }
}

/**
 * Tells updates whether the login page is showing with nothing on it that a reload would lose, in which
 * case a new version can be applied even though the user has touched the page.
 */
export function setLoginPageIdle(idle: boolean): void {
  loginPageIdle = idle
  updateWindowIdle()
}

/**
 * Asks the browser to look for a new service worker, such as when the lock or login screen shows. Also
 * applies one that was already waiting, which the browser doesn't announce again, if the page is untouched.
 */
export async function checkForAppUpdate(): Promise<void> {
  lastUpdateCheck = Date.now()
  await registration?.update().catch(() => undefined)
  await applyWaitingUpdateIfUntouched().catch(error => log.error('Failed to apply the new version', error))
}

/** Holds back updates while a login is under way, so a reload can't interrupt it. */
export async function whileLoggingIn<T>(login: () => Promise<T>): Promise<T> {
  // Even a cancelled login (say, a biometric prompt) means the user is using this page
  pageTouched = true
  loginsInProgress += 1
  updateWindowIdle()
  try {
    return await login()
  } finally {
    loginsInProgress -= 1
    updateWindowIdle()
    if (useAppStore.getState().loggedIn) {
      // Don't lock the user out straight after they logged in. The snackbar stays up to ask again.
      updateRequested = false
    } else {
      applyPendingUpdate()
    }
  }
}

/**
 * Applies the new version as soon as it is ready, even mid-session. For when this build can no
 * longer work, such as when the server turns away its writes.
 */
export function forceAppUpdate(): void {
  forceUpdate = true
  applyPendingUpdate()
}
