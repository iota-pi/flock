import { useCallback, useState } from 'react'
import download from 'js-file-download'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Divider from '@mui/material/Divider'
import Typography from '@mui/material/Typography'

import BasePage from './BasePage'
import type { Item } from 'src/state/items'
import useSettings from 'src/hooks/useSettings'
import { BACKUP_FILE_NAME } from 'src/hooks/useBackupAndRestore'
import type { SubscriptionChange } from 'src/hooks/useSubscriptionSettings'
import { useDialogState } from 'src/hooks/useDialogState'
import type { BackupPayloadV2 } from 'src/types/backup'
import SettingsItemsList from './settings/SettingsItemsList'
import SettingsDialogs from './settings/SettingsDialogs'
import type { SettingsActionId } from './settings/settingsConfig'
import { useVisibleItems } from 'src/state/selectors'
import RemoveAccountDialog from '../dialogs/RemoveAccountDialog'
import { createLogger } from 'src/utils/logger'
import { formatAccountId } from '@vault/shared'
import { requestAppUpdate } from 'src/app/appUpdate'
import { getAppVersion } from 'src/app/appVersion'
import { isAppUpdateAvailable } from 'src/state/slices/uiSlice'
import { useAppStore } from 'src/state/store'
import { describeAppUpdate } from '../AppUpdateSnackbar'

const log = createLogger('Settings')


function SettingsPage() {
  const items = useVisibleItems()
  const existingPeople = items.filter(item => item.type === 'person')
  const { actions, values } = useSettings(items)
  const goalDialog = useDialogState('goal')
  const restoreDialog = useDialogState('restore')
  const recoveryDialog = useDialogState('dataRecovery')
  const importDialog = useDialogState('import')
  const subscriptionDialog = useDialogState('subscription')
  const defaultFrequencyDialog = useDialogState('defaultFrequency')
  const changePasswordDialog = useDialogState('changePassword')
  const reencryptDialog = useDialogState('reencrypt')
  const autoLockDialog = useDialogState('autoLock')
  const [confirmRemoveAccountOpen, setConfirmRemoveAccountOpen] = useState(false)
  const setUi = useAppStore(state => state.setUi)
  // Still offered here after the user put off the update prompt
  const appUpdateAvailable = useAppStore(isAppUpdateAvailable)

  const onExport = useCallback(
    async () => {
      try {
        const json = await actions.handleExport()
        download(json, BACKUP_FILE_NAME)
      } catch (err) {
        log.error('Export failed', err)
      }
    },
    [actions],
  )

  const handleConfirmRemoveAccount = useCallback(() => {
    setConfirmRemoveAccountOpen(false)
    void actions.handleRemoveAccountFromDevice()
  }, [actions])

  const actionHandlers: Record<SettingsActionId, () => void> = {
    lock: () => {
      void actions.handleLock()
    },
    removeAccount: () => {
      setConfirmRemoveAccountOpen(true)
    },
    deleteAccount: () => {
      setUi({ deleteAccountOpen: true })
    },
    toggleDarkMode: actions.handleToggleDarkMode,
    toggleBiometrics: () => {
      void actions.handleToggleBiometrics()
    },
    togglePrayForDates: () => {
      void actions.handleTogglePrayForDates()
    },
    openAutoLockDialog: autoLockDialog.openDialog,
    openGoalDialog: goalDialog.openDialog,
    openDefaultFrequencyDialog: defaultFrequencyDialog.openDialog,
    openSubscriptionDialog: subscriptionDialog.openDialog,
    openChangePasswordDialog: changePasswordDialog.openDialog,
    exportData: () => {
      void onExport()
    },
    openRestoreDialog: restoreDialog.openDialog,
    openRecoveryDialog: recoveryDialog.openDialog,
    openImportDialog: importDialog.openDialog,
    forceSync: () => {
      void actions.handleForceFullSync()
    },
  }

  const handleRestoreConfirm = useCallback(async (payload: BackupPayloadV2) => {
    const saved = await actions.handleConfirmRestore(payload)
    if (saved) {
      restoreDialog.closeDialog()
    }
  }, [actions, restoreDialog])

  const handleImportConfirm = useCallback(async (items: Item[]) => {
    const saved = await actions.handleConfirmImport(items)
    if (saved) {
      importDialog.closeDialog()
    }
  }, [actions, importDialog])

  const handleSubscriptionSave = useCallback(async (change: SubscriptionChange) => {
    const saved = await actions.handleSubscribe(change)
    if (saved) {
      subscriptionDialog.closeDialog()
    }
  }, [actions, subscriptionDialog])

  return (
    <BasePage>
      <Box sx={{
        padding: 2
      }}>
        <Typography variant="h4" gutterBottom sx={{
          fontWeight: 300
        }}>
          Settings
        </Typography>

        <Typography color="textSecondary">
          Account ID: {formatAccountId(values.account)}
        </Typography>
        <Typography color="textSecondary">
          Version: {getAppVersion()}
        </Typography>

        {appUpdateAvailable && (
          <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, mt: 1 }}>
            <Typography>{describeAppUpdate(true)}</Typography>
            <Button size="small" variant="outlined" onClick={requestAppUpdate}>
              Update
            </Button>
          </Box>
        )}
      </Box>
      <Divider />
      <SettingsItemsList actionHandlers={actionHandlers} values={values} />
      <SettingsDialogs
        defaultFrequencies={values.defaultFrequencies}
        dialogs={{
          autoLock: autoLockDialog,
          defaultFrequency: defaultFrequencyDialog,
          goal: goalDialog,
          import: importDialog,
          dataRecovery: recoveryDialog,
          restore: restoreDialog,
          subscription: subscriptionDialog,
          changePassword: changePasswordDialog,
          reencrypt: reencryptDialog,
        }}
        existingPeople={existingPeople}
        handlers={{
          onImportConfirm: handleImportConfirm,
          onRestoreConfirm: handleRestoreConfirm,
          onSaveAutoLockSettings: actions.saveAutoLockSettings,
          onSaveDefaultFrequencies: actions.saveDefaultFrequencies,
          onSubscriptionSave: handleSubscriptionSave,
        }}
        naturalGoal={values.naturalGoal}
      />
      <RemoveAccountDialog
        onCancel={() => setConfirmRemoveAccountOpen(false)}
        onConfirm={handleConfirmRemoveAccount}
        onExport={() => {
          void onExport()
        }}
        open={confirmRemoveAccountOpen}
      />
    </BasePage>
  )
}

export default SettingsPage
