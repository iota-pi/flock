import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { addDays, endOfMonth, format } from 'date-fns'
import SubscriptionDialog from './SubscriptionDialog'
import * as notificationClientModule from '../../api/notificationClient'
import useSubscriptionSettings, { type SubscriptionChange } from '../../hooks/useSubscriptionSettings'
import { useAppStore } from '../../state/store'
import * as selectorsModule from '../../state/selectors'
import { checkA11y } from '../../testUtils/axe'
import * as pushNotificationsModule from '../../utils/pushNotifications'
import { spyOnExports } from '../../utils/testUtils'
import type { Reminder } from '../../vault/types'

const account = 'acct-1'
const everyDay = [0, 1, 2, 3, 4, 5, 6]
const stored: Reminder[] = [{ time: '07:30', days: [1, 2, 3, 4, 5] }, { time: '20:00', days: [0] }]
const isoDate = (daysAhead: number) => format(addDays(new Date(), daysAhead), 'yyyy-MM-dd')

describe('SubscriptionDialog', () => {
  const getReminderSettings = vi.fn()
  const isDeviceSubscribed = vi.fn()
  const snoozeReminders = vi.fn()
  const subscribe = vi.fn()
  const unsubscribe = vi.fn()
  const turnOffReminders = vi.fn()
  const setAutoSnooze = vi.fn()
  const setMessage = vi.fn()
  const onClose = vi.fn()

  function setStored({ reminders = stored, reminderEnabled = true, snoozeRemindersUntil = null as string | null } = {}) {
    getReminderSettings.mockResolvedValue({
      success: true,
      reminderEnabled,
      reminders,
      reminderTime: reminders[0].time,
      reminderTimezone: 'UTC',
      snoozeRemindersUntil,
    })
  }

  // Saves as the settings page does
  function TestDialog() {
    const { actions } = useSubscriptionSettings({ setMessage })
    const handleSave = async (change: SubscriptionChange) => {
      if (await actions.handleSubscribe(change)) onClose()
    }
    return <SubscriptionDialog open onClose={onClose} onSave={handleSave} />
  }

  const getToggle = () => screen.findByRole('switch', { name: 'Prayer reminders on this device' })
  const getSave = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' })
  const getTimes = () => screen.getAllByRole<HTMLSelectElement>('combobox', { name: 'Time' })
  const getReminder = (index: number) => within(screen.getByRole('group', { name: `Reminder ${index}` }))
  const nothingSaved = () => {
    [subscribe, unsubscribe, turnOffReminders, snoozeReminders].forEach(fn => expect(fn).not.toHaveBeenCalled())
  }

  beforeEach(() => {
    [getReminderSettings, isDeviceSubscribed, snoozeReminders, subscribe, unsubscribe, turnOffReminders, setAutoSnooze]
      .forEach(fn => fn.mockReset().mockResolvedValue(undefined))
    setMessage.mockReset()
    onClose.mockReset()
    useAppStore.setState({ account })
    isDeviceSubscribed.mockResolvedValue(true)
    setStored()
    spyOnExports(notificationClientModule, { getReminderSettings, snoozeReminders })
    spyOnExports(pushNotificationsModule, { isDeviceSubscribed, subscribe, unsubscribe, turnOffReminders })
    spyOnExports(selectorsModule, { useMetadata: vi.fn(() => [true, setAutoSnooze]) })
  })

  it('shows the stored schedule and passes accessibility audits', async () => {
    const { baseElement } = render(<TestDialog />)
    expect((await getToggle() as HTMLInputElement).checked).toBe(true)
    expect(getTimes().map(({ value }) => value)).toEqual(['07:30', '20:00'])
    expect(getReminder(2).getByRole('button', { name: 'Sunday' }).getAttribute('aria-pressed')).toBe('true')
    expect(getReminder(2).getByRole('button', { name: 'Monday' }).getAttribute('aria-pressed')).toBe('false')
    await checkA11y(baseElement.querySelector('[role="dialog"]')!)
  })

  it('edits, adds and removes reminders', async () => {
    render(<TestDialog />)
    await getToggle()
    fireEvent.change(getTimes()[0], { target: { value: '21:15' } })
    fireEvent.click(getReminder(1).getByRole('button', { name: 'Saturday' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove 8:00 pm reminder' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add reminder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add reminder' }))
    expect(document.activeElement).toBe(getTimes()[1])
    fireEvent.click(getSave())

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(subscribe).toHaveBeenCalledWith(account, [
      { time: '08:00', days: everyDay },
      { time: '21:15', days: [1, 2, 3, 4, 5, 6] },
    ])
    expect(snoozeReminders).not.toHaveBeenCalled()
    expect(setAutoSnooze).not.toHaveBeenCalled()
  })

  it('refuses a reminder with no days, or with the same time as another', async () => {
    render(<TestDialog />)
    await getToggle()
    fireEvent.click(getReminder(2).getByRole('button', { name: 'Sunday' }))
    expect(screen.getByText('Choose at least one day')).toBeDefined()
    expect(getSave().disabled).toBe(true)

    fireEvent.click(getReminder(2).getByRole('button', { name: 'Monday' }))
    expect(getSave().disabled).toBe(false)

    fireEvent.change(getTimes()[1], { target: { value: '07:30' } })
    expect(screen.getAllByText('Another reminder has this time')).toHaveLength(2)
    expect(getSave().disabled).toBe(true)
  })

  it('stops at eight reminders, and keeps at least one', async () => {
    setStored({ reminders: [stored[0]] })
    render(<TestDialog />)
    await getToggle()
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
    const add = screen.getByRole<HTMLButtonElement>('button', { name: 'Add reminder' })
    for (let i = 1; i < 8; i += 1) fireEvent.click(add)
    expect(getTimes()).toHaveLength(8)
    expect(add.disabled).toBe(true)
    expect(screen.getByText('You can have up to 8 reminders')).toBeDefined()
    expect(getSave().disabled).toBe(false)
  })

  describe('this device', () => {
    it('shows off when only other devices are subscribed, and saving changes nothing', async () => {
      isDeviceSubscribed.mockResolvedValue(false)
      render(<TestDialog />)
      expect((await getToggle() as HTMLInputElement).checked).toBe(false)
      fireEvent.click(getSave())
      expect(onClose).toHaveBeenCalled()
      nothingSaved()
    })

    it("turns on with the account's stored schedule", async () => {
      isDeviceSubscribed.mockResolvedValue(false)
      render(<TestDialog />)
      fireEvent.click(await getToggle())
      fireEvent.click(getSave())
      await waitFor(() => expect(subscribe).toHaveBeenCalledWith(account, stored))
    })

    it('turns off without affecting other devices', async () => {
      render(<TestDialog />)
      fireEvent.click(await getToggle())
      const others = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Also turn off on my other devices' })
      expect(others.checked).toBe(false)
      fireEvent.click(getSave())
      await waitFor(() => expect(onClose).toHaveBeenCalled())
      expect(unsubscribe).toHaveBeenCalledWith(account)
      expect(turnOffReminders).not.toHaveBeenCalled()
      expect(subscribe).not.toHaveBeenCalled()
    })

    it('turns off other devices too when asked', async () => {
      render(<TestDialog />)
      fireEvent.click(await getToggle())
      fireEvent.click(screen.getByRole('checkbox', { name: 'Also turn off on my other devices' }))
      fireEvent.click(getSave())
      await waitFor(() => expect(turnOffReminders).toHaveBeenCalledWith(account))
      expect(unsubscribe).toHaveBeenCalledWith(account)
    })

    it('still turns off after a failed attempt to turn on', async () => {
      isDeviceSubscribed.mockResolvedValue(false)
      subscribe.mockRejectedValue(new Error('offline'))
      render(<TestDialog />)
      fireEvent.click(await getToggle())
      fireEvent.click(getSave())
      await waitFor(() => expect(setMessage).toHaveBeenCalled())
      await waitFor(() => expect(getSave().disabled).toBe(false))
      fireEvent.click(await getToggle())
      fireEvent.click(getSave())
      await waitFor(() => expect(unsubscribe).toHaveBeenCalledWith(account))
    })
  })

  describe('pausing', () => {
    it('pauses until a chosen date, after saving the schedule', async () => {
      render(<TestDialog />)
      await getToggle()
      fireEvent.click(screen.getByRole('button', { name: /choose date/i }))
      // The calendar opens at the month of the first date allowed, which is tomorrow
      const lastDay = endOfMonth(addDays(new Date(), 1))
      fireEvent.click(await screen.findByRole('gridcell', { name: format(lastDay, 'd') }))
      const ok = screen.queryByRole('button', { name: 'OK' })
      if (ok) fireEvent.click(ok)
      fireEvent.click(screen.getByRole('button', { name: 'Save', hidden: true }))
      await waitFor(() => expect(snoozeReminders).toHaveBeenCalledWith(account, format(lastDay, 'yyyy-MM-dd')))
      expect(subscribe.mock.invocationCallOrder[0]).toBeLessThan(snoozeReminders.mock.invocationCallOrder[0])
    })

    it('ends a pause', async () => {
      setStored({ snoozeRemindersUntil: isoDate(5) })
      render(<TestDialog />)
      await getToggle()
      expect(screen.getByText(/No reminders until they start again on/)).toBeDefined()
      fireEvent.click(screen.getByRole('button', { name: /clear/i }))
      fireEvent.click(getSave())
      await waitFor(() => expect(snoozeReminders).toHaveBeenCalledWith(account, null))
    })

    it('leaves an unchanged pause alone', async () => {
      setStored({ snoozeRemindersUntil: isoDate(1) })
      render(<TestDialog />)
      await getToggle()
      expect(screen.getByText(/No reminders until they start again on/)).toBeDefined()
      fireEvent.click(getSave())
      await waitFor(() => expect(onClose).toHaveBeenCalled())
      expect(snoozeReminders).not.toHaveBeenCalled()
    })

    it.each([0, -3])('shows a pause that ended %i days from now as none', async daysAhead => {
      setStored({ snoozeRemindersUntil: isoDate(daysAhead) })
      render(<TestDialog />)
      await getToggle()
      expect(screen.getByText('Reminders start again on this date')).toBeDefined()
      fireEvent.click(getSave())
      await waitFor(() => expect(onClose).toHaveBeenCalled())
      expect(snoozeReminders).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it("can't be saved or edited until the settings have loaded", async () => {
      const { promise, resolve } = Promise.withResolvers<unknown>()
      getReminderSettings.mockReturnValue(promise)
      render(<TestDialog />)
      expect(screen.queryByRole('switch')).toBeNull()
      expect(getSave().disabled).toBe(true)
      await act(async () => resolve({ reminderEnabled: true, reminders: stored }))
      expect(await getToggle()).toBeDefined()
      expect(getSave().disabled).toBe(false)
    })

    it('offers to try again when the settings fail to load', async () => {
      getReminderSettings.mockRejectedValue(new Error('offline'))
      render(<TestDialog />)
      const retry = await screen.findByRole('button', { name: 'Try again' })
      expect(getSave().disabled).toBe(true)
      setStored()
      fireEvent.click(retry)
      await getToggle()
      expect(getTimes().map(({ value }) => value)).toEqual(['07:30', '20:00'])
    })

    it('reports a failed save and keeps what was entered', async () => {
      subscribe.mockRejectedValueOnce(new Error('offline'))
      render(<TestDialog />)
      await getToggle()
      fireEvent.change(getTimes()[0], { target: { value: '09:45' } })
      fireEvent.click(getSave())
      await waitFor(() => expect(setMessage).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' })))
      expect(onClose).not.toHaveBeenCalled()
      expect(getTimes()[0].value).toBe('09:45')

      await waitFor(() => expect(getSave().disabled).toBe(false))
      fireEvent.click(getSave())
      await waitFor(() => expect(onClose).toHaveBeenCalled())
    })
  })
})
