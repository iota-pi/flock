import { useEffect, useRef } from 'react'
import { useLoggedIn, usePrayerScheduleInputs, useMetadata } from '../state/selectors'
import { useAppStore } from '../state/store'
import { useDueForPrayer } from './useDueForPrayer'
import { useToday } from './useToday'
import { isPrayerCompletedForToday } from '../utils/prayer'
import { clearReminderNotifications } from '../utils/pushNotifications'
import { snoozeReminders } from '../api/notificationClient'
import { formatDate } from '../utils'
import { createLogger } from 'src/utils/logger'

const log = createLogger('useAutoClearPrayerNotifications')

/**
 * Once today's prayers are finished (here, or on another device once that has synced), clears any
 * prayer reminder that is showing on this device and snoozes the rest of the day's reminders.
 */
export function useAutoClearPrayerNotifications(): void {
  const loggedIn = useLoggedIn()
  const account = useAppStore(state => state.account)
  const dataStatus = useAppStore(state => state.dataStatus)
  const { items, prayerGoal } = usePrayerScheduleInputs()
  const today = useToday()
  const { dueIds } = useDueForPrayer(items, today)
  const [autoSnoozeWhenCompleted = true] = useMetadata('autoSnoozeWhenCompleted', true)

  const lastSnoozedDateRef = useRef<string | null>(null)

  useEffect(() => {
    if (!loggedIn || !account || dataStatus !== 'ready') {
      return
    }

    const isCompleted = isPrayerCompletedForToday(items, prayerGoal, today, dueIds)
    if (!isCompleted) {
      return
    }

    const todayStr = formatDate(today)
    const clearReminders = () => {
      // A page waking from overnight sleep still has yesterday as `today` for a moment, and mustn't
      // clear this morning's reminder because yesterday's prayers were finished
      if (formatDate(new Date()) !== todayStr) return
      void clearReminderNotifications()
      useAppStore.getState().setUi({ prayerReminderTarget: null })
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') clearReminders()
    }

    clearReminders()
    if (autoSnoozeWhenCompleted && lastSnoozedDateRef.current !== todayStr) {
      lastSnoozedDateRef.current = todayStr
      void snoozeReminders(account).catch(err => {
        log.warn('Failed to auto-snooze reminders after prayer completion:', err)
      })
    }

    // A reminder can still arrive after this, in the background: a push service may deliver one late,
    // and the snooze may be off or have failed. Opening Flock again clears it.
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', clearReminders)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', clearReminders)
    }
  }, [
    account,
    autoSnoozeWhenCompleted,
    dataStatus,
    dueIds,
    items,
    loggedIn,
    prayerGoal,
    today,
  ])
}
