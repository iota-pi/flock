import { useAppStore } from '../state/store'
import { createLogger } from '../utils/logger'
import { getNotificationTarget } from '../utils/notificationTarget'
import { SyncBridge } from './vault/syncBridge'

const log = createLogger('notificationMessages')

/** Opens the page of a prayer reminder (a path from getNotificationTarget) that the user chose in this tab */
export function openNotificationTarget(target: string, navigate: (path: string) => unknown): void {
  // The user chose this tab, so it takes the account back from whichever tab has it
  const { account, displaced, setDisplaced } = useAppStore.getState()
  if (displaced && account) {
    setDisplaced(false)
    void SyncBridge.takeOverHere(account).catch(log.error)
  }
  navigate(target)
}

/** Handles what the service worker posts about prayer reminders */
export function handleNotificationMessage(data: unknown, navigate: (path: string) => unknown): void {
  const { type, url } = (data ?? {}) as { type?: unknown, url?: unknown }
  if (type === 'NOTIFICATION_CLICK_NAVIGATE') {
    openNotificationTarget(getNotificationTarget(url, window.location.origin), navigate)
  } else if (type === 'PASSIVE_PUSH_NOTIFICATION') {
    // Sent instead of showing a notification, as this window is focused
    useAppStore.getState().setUi({ prayerReminderTarget: getNotificationTarget(url, window.location.origin) })
  }
}
