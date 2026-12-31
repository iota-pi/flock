import { useAppStore } from '../state/store'
import { handleNotificationMessage } from './notificationMessages'

describe('handleNotificationMessage', () => {
  const navigate = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('location', { ...window.location, origin: 'https://flock.example' })
    navigate.mockReset()
    useAppStore.setState({ displaced: false, prayerReminderTarget: null })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useAppStore.setState({ prayerReminderTarget: null })
  })

  it('holds a reminder that came while the app was focused for the snackbar', () => {
    handleNotificationMessage({ type: 'PASSIVE_PUSH_NOTIFICATION', url: '/people' }, navigate)
    expect(useAppStore.getState().prayerReminderTarget).toBe('/people')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('only takes pages of this app from a reminder', () => {
    handleNotificationMessage({ type: 'PASSIVE_PUSH_NOTIFICATION', url: 'https://elsewhere.example/' }, navigate)
    expect(useAppStore.getState().prayerReminderTarget).toBe('/')
  })

  it("opens a clicked notification's page", () => {
    handleNotificationMessage({ type: 'NOTIFICATION_CLICK_NAVIGATE', url: '/people' }, navigate)
    expect(navigate).toHaveBeenCalledWith('/people')
  })

  it('ignores other messages', () => {
    handleNotificationMessage({ type: 'PRECACHE_FAILED' }, navigate)
    handleNotificationMessage(null, navigate)
    expect(navigate).not.toHaveBeenCalled()
    expect(useAppStore.getState().prayerReminderTarget).toBeNull()
  })
})
