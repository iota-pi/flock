import { renderHook } from '@testing-library/react'
import { useAutoClearPrayerNotifications } from './useAutoClearPrayerNotifications'
import { useAppStore } from '../state/store'

import { useLoggedIn, usePrayerScheduleInputs, useMetadata } from '../state/selectors'
import { useToday } from './useToday'
import { isPrayerCompletedForToday } from '../utils/prayer'
import { clearReminderNotifications } from '../utils/pushNotifications'
import { snoozeReminders } from '../api/notificationClient'
import * as selectorsModule from '../state/selectors'
import * as useTodayModule from './useToday'
import * as prayerModule from '../utils/prayer'
import * as pushNotificationsModule from '../utils/pushNotifications'
import * as notificationClientModule from '../api/notificationClient'
import { spyOnExports } from '../utils/testUtils'

beforeEach(() => {
  spyOnExports(selectorsModule, {
    useLoggedIn: vi.fn(),
    usePrayerScheduleInputs: vi.fn(),
    useMetadata: vi.fn(),
  })
  spyOnExports(useTodayModule, {
    useToday: vi.fn(),
  })
  spyOnExports(prayerModule, {
    isPrayerCompletedForToday: vi.fn(),
  })
  spyOnExports(pushNotificationsModule, {
    clearReminderNotifications: vi.fn().mockResolvedValue(undefined),
  })
  spyOnExports(notificationClientModule, {
    snoozeReminders: vi.fn().mockResolvedValue(undefined),
  })
})

describe('useAutoClearPrayerNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-02T10:00:00') })

    useAppStore.setState({
      account: 'test-account',
      dataStatus: 'ready',
    })

    vi.mocked(useLoggedIn).mockReturnValue(true)
    vi.mocked(useToday).mockReturnValue(new Date('2026-10-02T10:00:00'))
    vi.mocked(usePrayerScheduleInputs).mockReturnValue({
      items: [],
      prayerGoal: 3,
    })
    vi.mocked(useMetadata).mockReturnValue([true, vi.fn()])
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(false)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does nothing when not logged in', () => {
    vi.mocked(useLoggedIn).mockReturnValue(false)
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(true)

    renderHook(() => useAutoClearPrayerNotifications())

    expect(clearReminderNotifications).not.toHaveBeenCalled()
    expect(snoozeReminders).not.toHaveBeenCalled()
  })

  it('does nothing when dataStatus is initializing', () => {
    useAppStore.setState({ dataStatus: 'initializing' })
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(true)

    renderHook(() => useAutoClearPrayerNotifications())

    expect(clearReminderNotifications).not.toHaveBeenCalled()
    expect(snoozeReminders).not.toHaveBeenCalled()
  })

  it('does nothing when prayer is not completed for today', () => {
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(false)

    renderHook(() => useAutoClearPrayerNotifications())

    expect(clearReminderNotifications).not.toHaveBeenCalled()
    expect(snoozeReminders).not.toHaveBeenCalled()
  })

  it('clears notifications and snoozes reminders when prayer is completed', () => {
    useAppStore.setState({ prayerReminderTarget: '/' })
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(true)

    renderHook(() => useAutoClearPrayerNotifications())

    expect(clearReminderNotifications).toHaveBeenCalled()
    expect(snoozeReminders).toHaveBeenCalledWith('test-account')
    expect(useAppStore.getState().prayerReminderTarget).toBeNull()
  })

  it('only snoozes reminders once per day across multiple renders', () => {
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(true)

    const { rerender } = renderHook(() => useAutoClearPrayerNotifications())

    expect(clearReminderNotifications).toHaveBeenCalled()
    expect(snoozeReminders).toHaveBeenCalledTimes(1)

    rerender()

    // clearReminderNotifications may run on updates, but snoozeReminders must only call once
    expect(snoozeReminders).toHaveBeenCalledTimes(1)
  })

  it('clears notifications without snoozing reminders if autoSnoozeWhenCompleted is false', () => {
    vi.mocked(useMetadata).mockReturnValue([false, vi.fn()])
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(true)

    renderHook(() => useAutoClearPrayerNotifications())

    expect(clearReminderNotifications).toHaveBeenCalled()
    expect(snoozeReminders).not.toHaveBeenCalled()
  })

  it.each([
    ['becomes visible', () => document.dispatchEvent(new Event('visibilitychange'))],
    ['is focused', () => window.dispatchEvent(new Event('focus'))],
  ])('clears a reminder that came after prayer was completed when Flock %s', (_, wake) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(true)
    const { unmount } = renderHook(() => useAutoClearPrayerNotifications())
    vi.mocked(clearReminderNotifications).mockClear()

    wake()
    expect(clearReminderNotifications).toHaveBeenCalledTimes(1)
    expect(snoozeReminders).toHaveBeenCalledTimes(1)

    unmount()
    wake()
    expect(clearReminderNotifications).toHaveBeenCalledTimes(1)
  })

  it('keeps a reminder when Flock is opened before prayer is completed', () => {
    renderHook(() => useAutoClearPrayerNotifications())

    window.dispatchEvent(new Event('focus'))

    expect(clearReminderNotifications).not.toHaveBeenCalled()
  })

  it("keeps the next morning's reminder when a page wakes before it notices the new day", () => {
    vi.mocked(isPrayerCompletedForToday).mockReturnValue(true)
    renderHook(() => useAutoClearPrayerNotifications())
    vi.mocked(clearReminderNotifications).mockClear()

    vi.setSystemTime(new Date('2026-10-03T08:00:00'))
    window.dispatchEvent(new Event('focus'))

    expect(clearReminderNotifications).not.toHaveBeenCalled()
  })
})
