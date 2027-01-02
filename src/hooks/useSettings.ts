import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { SyncBridge } from '../app/vault/syncBridge'

import { getNaturalPrayerGoal } from '../utils/prayer'
import {
  enableBiometrics,
  clearBiometricData,
  hasBiometricData,
  subscribeBiometrics,
  isWebAuthnPrfSupported,
} from '@vault/client'
import { createLogger } from 'src/utils/logger'
import env from 'src/env'
import {
  getAutoLockSummary,
  readAutoLockSettings,
  writeAutoLockSettings,
  type AutoLockSettings,
} from '../app/vault/autoLockStore'
import { lockVaultEverywhere, removeVaultFromDevice } from '../app/vault/session'
import { useMetadata } from '../state/selectors'
import { useAppStore } from '../state/store'
import type { Frequency } from '../utils/frequencies'
import useBackupAndRestore from './useBackupAndRestore'
import useThemeSettings from './useThemeSettings'
import useSubscriptionSettings from './useSubscriptionSettings'
import type { Item } from '../state/items'
import { useDataRecovery } from './useDataRecovery'

const log = createLogger('useSettings')

export default function useSettings(items: Item[]) {
  const account = useAppStore(state => state.account)
  const setMessage = useAppStore(state => state.setMessage)

  const {
    actions: backupActions,
  } = useBackupAndRestore({ setMessage })
  const {
    actions: themeActions,
    values: themeValues,
  } = useThemeSettings()
  const {
    actions: subscriptionActions,
  } = useSubscriptionSettings({ setMessage })

  const { recoveryItems } = useDataRecovery()
  const recoveryItemsExist = recoveryItems.length > 0

  const [biometricsSupported, setBiometricsSupported] = useState(false)
  const biometricsEnabled = useSyncExternalStore(subscribeBiometrics, hasBiometricData, () => false)
  const [autoLockSettings, setAutoLockSettings] = useState(() => readAutoLockSettings())

  useEffect(() => {
    void isWebAuthnPrfSupported().then(setBiometricsSupported)
  }, [])

  const handleToggleBiometrics = useCallback(async () => {
    if (biometricsEnabled) {
      clearBiometricData()
      setMessage({ message: 'Biometric unlock disabled' })
    } else {
      try {
        await enableBiometrics(account)
        setMessage({ severity: 'success', message: 'Biometric unlock enabled' })
      } catch (err) {
        log.error('enableBiometrics failed', err)
        const msg = err instanceof Error ? err.message : 'Failed to enable biometrics'
        setMessage({ severity: 'error', message: msg })
      }
    }
  }, [account, biometricsEnabled, setMessage])

  const saveAutoLockSettings = useCallback((settings: AutoLockSettings) => {
    writeAutoLockSettings(settings)
    setAutoLockSettings(settings)
    setMessage({ message: 'Auto-lock settings saved' })
  }, [setMessage])

  // Actions
  const handleLock = useCallback(
    async () => {
      await lockVaultEverywhere()
      setMessage({ message: 'App locked' })
    },
    [setMessage],
  )

  const handleRemoveAccountFromDevice = useCallback(
    async () => {
      try {
        await removeVaultFromDevice()
        setMessage({ message: 'Signed out and removed local data' })
      } catch (error) {
        log.error('Failed to remove local data', error)
        setMessage({
          severity: 'error',
          message: 'Signed out, but some data could not be removed from this device. Close every Flock tab, '
            + "then clear this site's data in your browser settings.",
        })
      }
    },
    [setMessage],
  )

  const [defaultFrequencies, setDefaultFrequencies] = useMetadata(
    'defaultPrayerFrequency',
    { person: 'none', group: 'none', topic: 'none' },
  )

  const saveDefaultFrequencies = useCallback(async (d: Partial<Record<'person' | 'group' | 'topic', Frequency>>) => {
    try {
      await setDefaultFrequencies(prev => ({ ...(prev || {}), ...d }))
      setMessage({ message: 'Default prayer frequencies saved' })
    } catch (err) {
      setMessage({ message: 'Failed to save defaults', severity: 'error' })
      log.error('Failed to save default frequencies', err)
    }
  }, [setDefaultFrequencies, setMessage])

  const [prayForDates, setPrayForDates] = useMetadata('prayForDates', true)

  const handleTogglePrayForDates = useCallback(async () => {
    try {
      await setPrayForDates(prev => !prev)
    } catch (err) {
      setMessage({ message: 'Failed to save setting', severity: 'error' })
      log.error('Failed to save whether to pray for dates', err)
    }
  }, [setMessage, setPrayForDates])

  const handleForceFullSync = useCallback(async () => {
    try {
      const success = await SyncBridge.fullResync()
      if (success) {
        setMessage({ message: 'Full sync started', severity: 'success' })
      }
    } catch (err) {
      log.error('Sync failed', err)
      setMessage({ message: 'Sync failed', severity: 'error' })
    }
  }, [setMessage])

  // Values
  const naturalGoal = useMemo(() => getNaturalPrayerGoal(items), [items])
  const [goal] = useMetadata('prayerGoal', naturalGoal)

  return {
    actions: {
      handleConfirmImport: backupActions.handleConfirmImport,
      handleConfirmRestore: backupActions.handleConfirmRestore,
      handleExport: backupActions.handleExport,
      handleLock,
      handleRemoveAccountFromDevice,
      handleSubscribe: subscriptionActions.handleSubscribe,
      handleToggleDarkMode: themeActions.handleToggleDarkMode,
      handleToggleBiometrics,
      handleTogglePrayForDates,
      saveAutoLockSettings,
      saveDefaultFrequencies,
      handleForceFullSync,
    },
    values: {
      account,
      darkMode: themeValues.darkMode,
      defaultFrequencies,
      goal,
      recoveryItemsExist,
      naturalGoal,
      prayForDates,
      biometricsEnabled,
      biometricsSupported,
      // Sites without a VAPID key (staging) send no reminders (src/deployments.ts)
      remindersAvailable: Boolean(env.VAPID_PUBLIC_KEY),
      autoLockSummary: getAutoLockSummary(autoLockSettings),
    },
  }
}
