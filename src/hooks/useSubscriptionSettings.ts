import { useCallback } from 'react'
import type { BaseToastMessage } from '../state/slices/toastSlice'
import { useAppStore } from '../state/store'
import { snoozeReminders } from '../api/notificationClient'
import { subscribe, turnOffReminders, unsubscribe } from '../utils/pushNotifications'
import type { Reminder } from '../vault/types'
import { createLogger } from 'src/utils/logger'

const log = createLogger('useSubscriptionSettings')

type SetMessage = (payload: BaseToastMessage) => void

export type SubscriptionChange = {
  /** Turns reminders on for this device, and sets the account's schedule */
  enabled: true
  reminders: Reminder[]
  /** The first day reminders resume (YYYY-MM-DD), null to end a pause, or undefined to leave it as it is */
  pauseUntil?: string | null
} | {
  /** Turns reminders off for this device, or for the whole account with `allDevices` */
  enabled: false
  allDevices: boolean
}

type UseSubscriptionSettingsOptions = {
  setMessage: SetMessage
}

type UseSubscriptionSettingsResult = {
  actions: {
    handleSubscribe: (change: SubscriptionChange) => Promise<boolean>
  }
}

export default function useSubscriptionSettings({
  setMessage,
}: UseSubscriptionSettingsOptions): UseSubscriptionSettingsResult {
  const account = useAppStore(state => state.account)
  const handleSubscribe = useCallback(async (change: SubscriptionChange) => {
    try {
      if (change.enabled) {
        await subscribe(account, change.reminders)
        if (change.pauseUntil !== undefined) {
          await snoozeReminders(account, change.pauseUntil)
        }
        setMessage({ message: 'Reminders saved' })
      } else {
        await unsubscribe(account)
        if (change.allDevices) {
          await turnOffReminders(account)
        }
        setMessage({ message: `Reminders turned off on ${change.allDevices ? 'all your devices' : 'this device'}` })
      }
      return true
    } catch (error) {
      setMessage({ message: 'Failed to save reminders', severity: 'error' })
      log.error('Reminder update failed', error)
      return false
    }
  }, [account, setMessage])

  return {
    actions: {
      handleSubscribe,
    },
  }
}