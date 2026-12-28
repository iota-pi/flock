import { getOnlineState } from '../utils/onlineStatus'
import type { VaultBroadcastEvent } from '../keys/vaultEvents'
import { getVaultStorageNames } from '../shared/storageNames'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { fireAndForget } from '../utils/fireAndForget'
import { createLogger } from '../utils/logger'

const log = createLogger('SyncDOMListeners')

export interface SyncDOMListenersCallbacks {
  setOnlineState: (isOnline: boolean) => Promise<void> | void
  onReconnect: () => Promise<void> | void
  onVisibilityHidden: () => void
  /**
   * The page's visibility: reported when listening starts, when it changes, and when the window gets
   * focus. `returned` says the user just came back to the page (it became visible or got focus).
   */
  onVisibilityChange: (visible: boolean, returned: boolean) => void
  onKeyringChange: () => void
  /** The user used the visible page (input of any kind), at most once per `activityReportThrottle` */
  onUserActivity: () => void
}

/** Input that shows the user is using the page */
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

export class SyncDOMListeners {
  private callbacks: SyncDOMListenersCallbacks | null = null
  /** Removes every listener when aborted. Set exactly while listening. */
  private listening: AbortController | null = null
  private lastActivityReportAt = -Infinity
  private eventSequence = 0

  /**
   * Starts listening. When already listening (the worker restarted), only replaces the callbacks.
   * `startedOnline` is the online state the worker was started with. A change since then is handled now,
   * since its event came before anything listened, or before the worker could be told.
   */
  start(callbacks: SyncDOMListenersCallbacks, { startedOnline }: { startedOnline: boolean }): void {
    this.callbacks = callbacks
    if (!this.listening) {
      this.listening = new AbortController()
      this.addListeners(this.listening.signal)
    }
    callbacks.onVisibilityChange(document.visibilityState !== 'hidden', false)
    if (getOnlineState() !== startedOnline) this.reportNetworkChange()
  }

  private reportNetworkChange(): void {
    fireAndForget(this.handleNetworkChange(), 'SyncDOMListeners:handleNetworkChange')
  }

  stop(): void {
    this.listening?.abort()
    this.listening = null
    this.callbacks = null
    this.lastActivityReportAt = -Infinity
    this.eventSequence += 1
  }

  private addListeners(signal: AbortSignal): void {
    window.addEventListener('online', () => this.reportNetworkChange(), { signal })
    window.addEventListener('offline', () => this.reportNetworkChange(), { signal })

    document.addEventListener('visibilitychange', () => {
      this.reportHidden()
      this.reportReturned()
    }, { signal })
    window.addEventListener('pagehide', () => this.reportHidden(), { signal })
    // A window beside another one stays visible, so coming back to it only shows as focus
    window.addEventListener('focus', () => this.reportReturned(), { signal })

    for (const type of ACTIVITY_EVENTS) {
      window.addEventListener(type, () => this.reportActivity(), { capture: true, passive: true, signal })
    }

    window.addEventListener('storage', event => {
      if (event.key === getVaultStorageNames().keyringCacheKey) {
        this.callbacks?.onKeyringChange()
      }
    }, { signal })

    this.listenForVaultEvents(signal)
  }

  private listenForVaultEvents(signal: AbortSignal): void {
    if (typeof BroadcastChannel === 'undefined') return
    try {
      const channel = new BroadcastChannel(getVaultStorageNames().vaultEventsChannel)
      channel.onmessage = (ev: MessageEvent<VaultBroadcastEvent>) => {
        if (ev.data?.type === 'KEY_ROTATED' || ev.data?.type === 'PASSWORD_CHANGED') {
          this.callbacks?.onKeyringChange()
        }
      }
      signal.addEventListener('abort', () => channel.close())
    } catch (err) {
      log.warn('Failed to create vault events BroadcastChannel:', err)
    }
  }

  private reportHidden(): void {
    if (document.visibilityState !== 'hidden') return
    this.callbacks?.onVisibilityHidden()
    this.callbacks?.onVisibilityChange(false, false)
  }

  private reportReturned(): void {
    if (document.visibilityState !== 'visible') return
    this.callbacks?.onVisibilityChange(true, true)
  }

  private reportActivity(): void {
    if (document.visibilityState !== 'visible') return
    const now = Date.now()
    if (now - this.lastActivityReportAt < SYNC_TIMEOUTS.activityReportThrottle) return
    this.lastActivityReportAt = now
    this.callbacks?.onUserActivity()
  }

  private async handleNetworkChange(): Promise<void> {
    const { callbacks } = this
    if (!callbacks) return

    this.eventSequence += 1
    const seq = this.eventSequence
    const isOnline = getOnlineState()

    try {
      await callbacks.setOnlineState(isOnline)
    } catch (err) {
      log.error('Error handling network change:', err)
      return
    }

    // Skip the reconnect if we're offline, or if a newer event or a stop came while awaiting
    if (!isOnline || seq !== this.eventSequence || !getOnlineState()) return

    try {
      await callbacks.onReconnect()
    } catch (error) {
      log.error('onReconnect callback failed:', error)
    }
  }
}
