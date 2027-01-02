import {
  DeleteIcon,
  DownloadIcon,
  FollowUpIcon,
  FrequencyIcon,
  LockIcon,
  type MuiIconType,
  NotificationIcon,
  PersonIcon,
  RestoreIcon,
  SignOutIcon,
  UploadIcon,
  PasswordIcon,
  FingerprintIcon,
  PrayerIcon,
  SyncIcon,
} from '../../Icons'

export type SettingsActionId =
  | 'lock'
  | 'removeAccount'
  | 'deleteAccount'
  | 'toggleDarkMode'
  | 'toggleBiometrics'
  | 'togglePrayForDates'
  | 'openAutoLockDialog'
  | 'openGoalDialog'
  | 'openDefaultFrequencyDialog'
  | 'openSubscriptionDialog'
  | 'exportData'
  | 'openRestoreDialog'
  | 'openRecoveryDialog'
  | 'openImportDialog'
  | 'openChangePasswordDialog'
  | 'forceSync'

export type SettingsValueRenderer = 'none' | 'darkModeToggle' | 'goalValue' | 'biometricsToggle' | 'autoLockValue' | 'prayForDatesToggle'

type SettingsItemConfig = {
  type: 'item'
  id: string
  title: string
  icon?: MuiIconType
  action: SettingsActionId
  valueRenderer?: SettingsValueRenderer
  disabledWhen?: 'noRecoveryItems' | 'biometricsUnsupported' | 'remindersUnavailable'
  /** Shown in the error colour, for actions that destroy data */
  danger?: boolean
}

type SettingsDividerConfig = {
  type: 'divider'
  key: string
}

type SettingsConfigEntry = SettingsItemConfig | SettingsDividerConfig

export const settingsConfig: SettingsConfigEntry[] = [
  {
    type: 'item',
    id: 'lock',
    title: 'Lock',
    icon: LockIcon,
    action: 'lock',
  },
  {
    type: 'item',
    id: 'logout',
    title: 'Sign out & remove local data',
    icon: SignOutIcon,
    action: 'removeAccount',
  },
  { type: 'divider', key: 'd1' },
  {
    type: 'item',
    id: 'change-password',
    title: 'Change password',
    icon: PasswordIcon,
    action: 'openChangePasswordDialog',
  },
  {
    type: 'item',
    id: 'biometrics',
    title: 'Unlock with biometrics',
    icon: FingerprintIcon,
    action: 'toggleBiometrics',
    valueRenderer: 'biometricsToggle',
    disabledWhen: 'biometricsUnsupported',
  },
  {
    type: 'item',
    id: 'auto-lock',
    title: 'Auto-lock',
    icon: LockIcon,
    action: 'openAutoLockDialog',
    valueRenderer: 'autoLockValue',
  },
  { type: 'divider', key: 'd-pw' },
  {
    type: 'item',
    id: 'darkmode',
    title: 'Use dark mode',
    action: 'toggleDarkMode',
    valueRenderer: 'darkModeToggle',
  },
  { type: 'divider', key: 'd2' },
  {
    type: 'item',
    id: 'prayer-goal',
    title: 'Daily prayer goal',
    icon: PrayerIcon,
    action: 'openGoalDialog',
    valueRenderer: 'goalValue',
  },
  {
    type: 'item',
    id: 'pray-for-dates',
    title: 'Add people to the prayer list on their dates and follow-ups',
    icon: FollowUpIcon,
    action: 'togglePrayForDates',
    valueRenderer: 'prayForDatesToggle',
  },
  {
    type: 'item',
    id: 'default-frequency',
    title: 'Set default prayer frequency for new items',
    icon: FrequencyIcon,
    action: 'openDefaultFrequencyDialog',
  },
  { type: 'divider', key: 'd3' },
  {
    type: 'item',
    id: 'reminders',
    title: 'Prayer reminder notifications',
    icon: NotificationIcon,
    action: 'openSubscriptionDialog',
    disabledWhen: 'remindersUnavailable',
  },
  { type: 'divider', key: 'd4' },
  {
    type: 'item',
    id: 'export',
    title: 'Create a backup of your data',
    icon: DownloadIcon,
    action: 'exportData',
  },
  {
    type: 'item',
    id: 'restore',
    title: 'Restore from a backup',
    icon: UploadIcon,
    action: 'openRestoreDialog',
  },
  {
    type: 'item',
    id: 'data-recovery',
    title: 'Corrupted data recovery',
    icon: RestoreIcon,
    action: 'openRecoveryDialog',
    disabledWhen: 'noRecoveryItems',
  },
  {
    type: 'item',
    id: 'import-people',
    title: 'Import from CSV',
    icon: PersonIcon,
    action: 'openImportDialog',
  },
  {
    type: 'item',
    id: 'force-sync',
    title: 'Full sync now',
    icon: SyncIcon,
    action: 'forceSync',
  },
  { type: 'divider', key: 'd5' },
  {
    type: 'item',
    id: 'delete-account',
    title: 'Delete account',
    icon: DeleteIcon,
    action: 'deleteAccount',
    danger: true,
  },
  { type: 'divider', key: 'd6' },
]