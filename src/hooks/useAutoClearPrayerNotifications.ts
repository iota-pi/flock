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

    void clearReminderNotifications()
    useAppStore.getState().setUi({ prayerReminderTarget: null })

    const todayStr = formatDate(today)
    if (autoSnoozeWhenCompleted && lastSnoozedDateRef.current !== todayStr) {
      lastSnoozedDateRef.current = todayStr
      void snoozeReminders(account).catch(err => {
        log.warn('Failed to auto-snooze reminders after prayer completion:', err)
      })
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
