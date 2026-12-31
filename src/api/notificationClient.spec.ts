import { getReminderSettings, snoozeReminders, updateReminderSettings } from './notificationClient'
import { getTrpcClient } from './trpcClient'
import * as trpcClientModule from './trpcClient'
import { spyOnExports } from '../utils/testUtils'

const mockTrpcClient = {
  accounts: {
    getReminderSettings: { query: vi.fn() },
    snoozeReminders: { mutate: vi.fn() },
    updateReminderSettings: { mutate: vi.fn() },
  },
}

beforeEach(() => {
  spyOnExports(trpcClientModule, {
    getTrpcClient: vi.fn(() => mockTrpcClient),
  })
})

describe('notificationClient', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('snoozes reminders for the active account', async () => {
    vi.mocked(getTrpcClient().accounts.snoozeReminders.mutate).mockResolvedValue({
      success: true,
      snoozeRemindersUntil: '2026-09-21',
    })

    await snoozeReminders('acc-1', '2026-09-21')

    expect(getTrpcClient().accounts.snoozeReminders.mutate).toHaveBeenCalledWith({
      account: 'acc-1',
      snoozeUntilDate: '2026-09-21',
    })
  })

  it('sends the schedule, or leaves it out to keep the stored one', async () => {
    const { mutate } = mockTrpcClient.accounts.updateReminderSettings
    mutate.mockResolvedValue({ success: true })
    const reminders = [{ time: '08:15', days: [0, 6] }]

    await updateReminderSettings('acc-1', { reminderEnabled: true, reminders, reminderTimezone: 'UTC' })
    await updateReminderSettings('acc-1', { reminderEnabled: false, reminderTimezone: 'UTC' })

    expect(mutate.mock.calls).toEqual([
      [{ account: 'acc-1', reminderEnabled: true, reminders, reminderTimezone: 'UTC' }],
      [{ account: 'acc-1', reminderEnabled: false, reminderTimezone: 'UTC' }],
    ])
  })

  it('rejects when the settings cannot be read or saved', async () => {
    mockTrpcClient.accounts.getReminderSettings.query.mockResolvedValue({ success: false })
    mockTrpcClient.accounts.updateReminderSettings.mutate.mockRejectedValue(new Error('offline'))

    await expect(getReminderSettings('acc-1')).rejects.toThrow()
    await expect(updateReminderSettings('acc-1', { reminderEnabled: false, reminderTimezone: 'UTC' })).rejects.toThrow('offline')
  })
})
