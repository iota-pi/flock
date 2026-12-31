import { useEffect, useRef, useState } from 'react'
import { addDays, format, isValid, parseISO } from 'date-fns'
import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import Checkbox from '@mui/material/Checkbox'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import FormControlLabel from '@mui/material/FormControlLabel'
import FormHelperText from '@mui/material/FormHelperText'
import Stack from '@mui/material/Stack'
import Switch from '@mui/material/Switch'
import Typography from '@mui/material/Typography'
import { DatePicker } from '@mui/x-date-pickers/DatePicker'

import { getReminderSettings } from '../../api/notificationClient'
import type { SubscriptionChange } from '../../hooks/useSubscriptionSettings'
import { useToday } from '../../hooks/useToday'
import { MAX_REMINDERS } from '../../shared/schemas/notifications'
import { isDeviceSubscribed } from '../../utils/pushNotifications'
import { createReminder, normaliseReminders, sortReminders } from '../../utils/reminderSchedule'
import type { Reminder } from '../../vault/types'
import { AddIcon } from '../Icons'
import DateLocalization from '../ui/DateLocalization'
import ReminderFields from './ReminderFields'
import { useAppStore } from 'src/state/store'
import { useMetadata } from 'src/state/selectors'
import { createLogger } from 'src/utils/logger'

const log = createLogger('SubscriptionDialog')

const ISO_DATE = 'yyyy-MM-dd'
const LAST_PAUSE_DATE = new Date(2099, 11, 31)

interface Settings {
  /** Whether reminders reach this device now */
  onHere: boolean
  /** Whether the account's reminders are on, for whichever devices are subscribed */
  accountEnabled: boolean
  reminders: Reminder[]
  snoozeRemindersUntil: string | null
}

async function loadSettings(account: string): Promise<Settings> {
  const [settings, subscribed] = await Promise.all([getReminderSettings(account), isDeviceSubscribed(account)])
  return {
    onHere: subscribed && settings.reminderEnabled,
    accountEnabled: settings.reminderEnabled,
    reminders: normaliseReminders(settings.reminders),
    snoozeRemindersUntil: settings.snoozeRemindersUntil ?? null,
  }
}

interface Props {
  onClose: () => void,
  /** Closes the dialog if it succeeds, and reports it if it fails */
  onSave: (change: SubscriptionChange) => Promise<void>,
  open: boolean,
}

export default function SubscriptionDialog({ onClose, onSave, open }: Props) {
  const account = useAppStore(state => state.account)
  const [saving, setSaving] = useState(false)

  const handleSave = async (change: SubscriptionChange) => {
    setSaving(true)
    try {
      await onSave(change)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={saving ? undefined : onClose}
      fullWidth
      maxWidth="sm"
      aria-labelledby="subscription-dialog-title"
    >
      <DialogTitle id="subscription-dialog-title">
        Prayer Reminders
      </DialogTitle>
      {/* Unmounted while the dialog is closed, so each opening loads the settings again */}
      <SubscriptionSettings key={account} account={account} onClose={onClose} onSave={handleSave} saving={saving} />
    </Dialog>
  )
}

interface SettingsProps {
  account: string
  onClose: () => void
  onSave: (change: SubscriptionChange) => Promise<void>
  saving: boolean
}

/** Loads the settings before showing any fields, so that defaults can't be saved over them */
function SubscriptionSettings({ account, ...props }: SettingsProps) {
  const [attempt, setAttempt] = useState(0)
  const [settings, setSettings] = useState<Settings | 'loading' | 'failed'>('loading')

  useEffect(() => {
    let cancelled = false
    loadSettings(account).then(
      loaded => {
        if (!cancelled) setSettings(loaded)
      },
      error => {
        log.error('Failed to load reminder settings', error)
        if (!cancelled) setSettings('failed')
      },
    )
    return () => { cancelled = true }
  }, [account, attempt])

  if (typeof settings === 'object') {
    return <SubscriptionForm settings={settings} {...props} />
  }

  const handleRetry = () => {
    setSettings('loading')
    setAttempt(prev => prev + 1)
  }

  return (
    <>
      <DialogContent>
        {settings === 'loading' ? (
          <Stack sx={{ alignItems: 'center', py: 4 }}>
            <CircularProgress aria-label="Loading reminders" />
          </Stack>
        ) : (
          <Alert
            severity="error"
            action={<Button color="inherit" size="small" onClick={handleRetry}>Try again</Button>}
          >
            Your reminders couldn&apos;t be loaded. Check your connection.
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button data-cy="subscription-cancel" fullWidth onClick={props.onClose} variant="outlined">
          Cancel
        </Button>
        <Button data-cy="subscription-confirm" disabled fullWidth variant="contained">
          Save
        </Button>
      </DialogActions>
    </>
  )
}

type EditedReminder = Reminder & { key: number }

function SubscriptionForm({ onClose, onSave, saving, settings }: Omit<SettingsProps, 'account'> & { settings: Settings }) {
  const tomorrow = addDays(useToday(), 1)
  const [enabled, setEnabled] = useState(settings.onHere)
  const [allDevices, setAllDevices] = useState(false)
  const [reminders, setReminders] = useState<EditedReminder[]>(
    () => settings.reminders.map((reminder, key) => ({ ...reminder, key })),
  )

  // A pause that is over reads as none
  const [initialPause] = useState(() => (
    settings.snoozeRemindersUntil && settings.snoozeRemindersUntil >= format(tomorrow, ISO_DATE)
      ? settings.snoozeRemindersUntil
      : null
  ))
  const [pauseDate, setPauseDate] = useState(() => (initialPause ? parseISO(initialPause) : null))

  const [autoSnoozePref = true, setAutoSnoozePref] = useMetadata('autoSnoozeWhenCompleted', true)
  const [autoSnoozeEdit, setAutoSnoozeEdit] = useState<boolean>()
  const autoSnooze = autoSnoozeEdit ?? autoSnoozePref

  // A failed save may still have subscribed this device, so what was loaded no longer says it's off
  const [attempted, setAttempted] = useState(false)

  const listRef = useRef<HTMLDivElement>(null)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  // Adding and removing move the focus, which would otherwise be lost with the button that had it
  const focusNextRef = useRef<'added' | 'addButton'>(undefined)
  useEffect(() => {
    if (focusNextRef.current === 'added') {
      const selects = listRef.current?.querySelectorAll('select')
      selects?.[selects.length - 1]?.focus()
    } else if (focusNextRef.current === 'addButton') {
      addButtonRef.current?.focus()
    }
    focusNextRef.current = undefined
  }, [reminders])

  const isDuplicate = ({ key, time }: EditedReminder) => (
    reminders.some(other => other.key !== key && other.time === time)
  )
  const pauseValid = pauseDate === null
    || (isValid(pauseDate) && pauseDate >= tomorrow && pauseDate <= LAST_PAUSE_DATE)
  const pauseUntil = pauseDate && isValid(pauseDate) ? format(pauseDate, ISO_DATE) : null
  const pauseChanged = pauseUntil !== initialPause || (pauseDate !== null && !isValid(pauseDate))
  const valid = !enabled || (
    reminders.every(reminder => reminder.days.length > 0 && !isDuplicate(reminder))
    && (pauseValid || !pauseChanged)
  )

  const handleChange = (key: number, changes: Partial<Reminder>) => {
    setReminders(prev => prev.map(reminder => (reminder.key === key ? { ...reminder, ...changes } : reminder)))
  }

  const handleAdd = () => {
    focusNextRef.current = 'added'
    setReminders(prev => [
      ...prev,
      { ...createReminder(prev), key: Math.max(...prev.map(({ key }) => key)) + 1 },
    ])
  }
  const handleRemove = (removed: number) => {
    focusNextRef.current = 'addButton'
    setReminders(prev => prev.filter(({ key }) => key !== removed))
  }

  const handleToggle = (checked: boolean) => {
    setEnabled(checked)
    setAllDevices(false)
  }

  const handleSave = () => {
    if (!enabled) {
      // Already off here, so there's nothing to do unless other devices are to change
      if (!settings.onHere && !allDevices && !attempted) {
        onClose()
        return
      }
      setAttempted(true)
      void onSave({ enabled: false, allDevices })
      return
    }

    if (autoSnooze !== autoSnoozePref) {
      void setAutoSnoozePref(autoSnooze).catch(log.error)
    }
    setAttempted(true)
    void onSave({
      enabled: true,
      reminders: sortReminders(reminders),
      ...(pauseChanged ? { pauseUntil } : {}),
    })
  }

  return (
    <>
      <DialogContent>
        <Stack spacing={2}>
          <FormControlLabel
            control={
              <Switch
                checked={enabled}
                disabled={saving}
                onChange={event => handleToggle(event.target.checked)}
                color="primary"
                data-cy="subscription-toggle"
              />
            }
            label="Prayer reminders on this device"
          />

          {!enabled && settings.accountEnabled && (
            <FormControlLabel
              control={
                <Checkbox
                  checked={allDevices}
                  disabled={saving}
                  onChange={event => setAllDevices(event.target.checked)}
                  color="primary"
                  data-cy="subscription-all-devices"
                />
              }
              label="Also turn off on my other devices"
            />
          )}

          {enabled && (
            <>
              <Typography variant="body2" color="text.secondary">
                These times are shared by all your devices with reminders on.
              </Typography>

              <Stack ref={listRef} spacing={3}>
                {reminders.map((reminder, index) => (
                  <ReminderFields
                    key={reminder.key}
                    disabled={saving}
                    isDuplicate={isDuplicate(reminder)}
                    label={`Reminder ${index + 1}`}
                    onChange={changes => handleChange(reminder.key, changes)}
                    onRemove={reminders.length > 1 ? () => handleRemove(reminder.key) : undefined}
                    reminder={reminder}
                  />
                ))}
              </Stack>

              <div>
                <Button
                  ref={addButtonRef}
                  data-cy="subscription-add-reminder"
                  disabled={saving || reminders.length >= MAX_REMINDERS}
                  onClick={handleAdd}
                  startIcon={<AddIcon />}
                >
                  Add reminder
                </Button>
                {reminders.length >= MAX_REMINDERS && (
                  <FormHelperText>You can have up to {MAX_REMINDERS} reminders</FormHelperText>
                )}
              </div>

              <DateLocalization>
                <DatePicker
                  data-cy="subscription-pause-until"
                  disabled={saving}
                  format="dd/MM/yyyy"
                  label="Pause until (optional)"
                  maxDate={LAST_PAUSE_DATE}
                  minDate={tomorrow}
                  onChange={setPauseDate}
                  slotProps={{
                    field: { clearable: true },
                    textField: {
                      error: !pauseValid && pauseChanged,
                      fullWidth: true,
                      helperText: getPauseHelp(pauseDate, pauseValid),
                    },
                  }}
                  value={pauseDate}
                />
              </DateLocalization>

              <FormControlLabel
                control={
                  <Checkbox
                    checked={autoSnooze}
                    disabled={saving}
                    onChange={event => setAutoSnoozeEdit(event.target.checked)}
                    color="primary"
                    data-cy="subscription-auto-snooze"
                  />
                }
                label="Mute the rest of the day's reminders once the prayer schedule is finished"
              />
            </>
          )}
        </Stack>
      </DialogContent>

      <DialogActions>
        <Button
          data-cy="subscription-cancel"
          disabled={saving}
          fullWidth
          onClick={onClose}
          variant="outlined"
        >
          Cancel
        </Button>
        <Button
          color="primary"
          data-cy="subscription-confirm"
          disabled={saving || !valid}
          fullWidth
          onClick={handleSave}
          variant="contained"
          startIcon={saving ? <CircularProgress size={18} color="inherit" /> : null}
        >
          {saving ? 'Saving...' : 'Save'}
        </Button>
      </DialogActions>
    </>
  )
}

function getPauseHelp(date: Date | null, valid: boolean): string {
  if (!date) return 'Reminders start again on this date'
  if (!valid) return 'Choose a date from tomorrow on'
  return `No reminders until they start again on ${format(date, 'EEEE d MMMM yyyy')}`
}
