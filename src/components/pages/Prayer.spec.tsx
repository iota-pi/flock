import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { ThemeProvider } from '@mui/material/styles'
import { createMemoryRouter, RouterProvider } from 'react-router'

import type { ItemId } from '@vault/shared'
import * as notificationClient from 'src/api/notificationClient'
import { SyncBridge } from 'src/app/vault/syncBridge'
import { __test__ as todayInternals } from 'src/hooks/useToday'
import type { PersonItem } from 'src/shared/schemas/items'
import { getBlankPerson } from 'src/state/items'
import type { AccountMetadata } from 'src/state/metadata'
import { useAppStore } from 'src/state/store'
import getTheme from 'src/theme'
import * as pushNotifications from 'src/utils/pushNotifications'
import PrayerPage from './Prayer'

const NOW = new Date('2026-03-10T09:00:00')
const EARLIER_TODAY = new Date('2026-03-10T07:00:00').getTime()
const YESTERDAY = new Date('2026-03-09T09:00:00').getTime()

const lightTheme = getTheme(false)

/** Someone to pray for daily. Everyone is equally due, so the schedule is in name order. */
function person(name: string, overrides: Partial<PersonItem> = {}): PersonItem {
  return {
    ...getBlankPerson(name.toLowerCase() as ItemId, false),
    name,
    prayerFrequency: 'daily',
    prayedFor: [YESTERDAY],
    ...overrides,
  }
}

function renderPrayerPage(people: PersonItem[], metadata: AccountMetadata = {}) {
  useAppStore.setState({
    account: 'test-account',
    items: Object.fromEntries(people.map(item => [item.id, item])),
    itemIds: people.map(item => item.id),
    metadata,
  })
  const router = createMemoryRouter([{ path: '/', element: <PrayerPage /> }])
  render(
    <ThemeProvider theme={lightTheme}>
      <RouterProvider router={router} />
    </ThemeProvider>,
  )
  return router
}

const getCy = (id: string) => document.querySelector<HTMLElement>(`[data-cy="${id}"]`)!
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const startButton = () => getCy('start-prayer') as HTMLButtonElement

const listRows = () => [...document.querySelectorAll<HTMLElement>('[data-cy="list-item"]')]
const listedNames = () => listRows().map(row => row.textContent)
const listRow = (name: string) => listRows().find(row => row.textContent === name)!
const checkboxFor = (name: string) => within(listRow(name)).getByRole<HTMLInputElement>('checkbox')

/** The name of the item being prayed for, or undefined if none is on screen */
function activeName(): string | undefined {
  const name = getCy('item-name')
  return name && !name.closest('[aria-hidden="true"]') ? name.textContent : undefined
}

const stepStates = () => (
  [...document.querySelectorAll<HTMLElement>('[data-cy^="prayer-step-"]:not([data-cy="prayer-step-overview"])')]
    .map(step => step.dataset.state)
)
const isOnOverview = () => useAppStore.getState().current.type === 'overview'
const prayedFor = (name: string) => useAppStore.getState().items[name.toLowerCase()].prayedFor

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] })
  todayInternals.reset()

  vi.spyOn(SyncBridge, 'mutateItem').mockResolvedValue(undefined)
  vi.spyOn(SyncBridge, 'flushSync').mockResolvedValue(undefined)
  vi.spyOn(notificationClient, 'snoozeReminders').mockResolvedValue(undefined)
  vi.spyOn(pushNotifications, 'clearReminderNotifications').mockResolvedValue(undefined)

  useAppStore.setState(useAppStore.getInitialState(), true)
})

afterEach(() => {
  todayInternals.reset()
  vi.useRealTimers()
})

describe('PrayerPage overview', () => {
  it('has nothing to start when the schedule is empty', () => {
    renderPrayerPage([])

    expect(screen.getByText('No items in prayer schedule')).toBeTruthy()
    expect(startButton().disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Next item' })).toBeNull()
  })

  it("lists only the day's goal, most overdue first", () => {
    renderPrayerPage(
      [
        person('Alice'),
        person('Bob', { prayerFrequency: 'weekly' }),
        person('Carol'),
        person('Dan', { prayerFrequency: 'none' }),
        person('Erin', { archived: true }),
      ],
      { prayerGoal: 2 },
    )

    expect(listedNames()).toEqual(['Alice', 'Carol'])
    expect(screen.getByText(/^Daily Goal: 0/).textContent).toBe('Daily Goal: 0 / 2')
    expect(stepStates()).toEqual(['pending', 'pending'])
  })

  it('records and removes a prayer with the checkbox, without opening the item', () => {
    renderPrayerPage([person('Alice'), person('Bob')])

    fireEvent.click(checkboxFor('Alice'))
    expect(prayedFor('Alice')).toEqual([YESTERDAY, NOW.getTime()])
    expect(checkboxFor('Alice').checked).toBe(true)
    expect(screen.getByText(/^Daily Goal: 1/).textContent).toBe('Daily Goal: 1 / 2')

    fireEvent.click(checkboxFor('Alice'))
    expect(prayedFor('Alice')).toEqual([YESTERDAY])
    expect(checkboxFor('Alice').checked).toBe(false)
    expect(isOnOverview()).toBe(true)
  })

  it('opens the goal dialog', () => {
    renderPrayerPage([person('Alice')])

    click('Edit prayer goal')

    expect(screen.getByText('Customise Daily Prayer Goal')).toBeTruthy()
  })

  it('opens the item that was clicked', () => {
    renderPrayerPage([person('Alice'), person('Bob'), person('Carol')])

    fireEvent.click(listRow('Bob'))

    expect(activeName()).toBe('Bob')
  })
})

describe('PrayerPage session', () => {
  it('goes through each item to the finished screen, recording each prayer once', () => {
    renderPrayerPage([person('Alice'), person('Bob')])
    expect(activeName()).toBeUndefined()

    expect(startButton().textContent).toBe('Start')
    fireEvent.click(startButton())
    expect(activeName()).toBe('Alice')
    expect(stepStates()).toEqual(['active', 'pending'])
    // Opening an item doesn't count as praying for it
    expect(prayedFor('Alice')).toEqual([YESTERDAY])

    click('Next item')
    expect(activeName()).toBe('Bob')
    expect(stepStates()).toEqual(['complete', 'active'])
    expect(prayedFor('Alice')).toEqual([YESTERDAY, NOW.getTime()])
    expect(prayedFor('Bob')).toEqual([YESTERDAY])

    click('Finish prayer')
    expect(activeName()).toBeUndefined()
    expect(screen.getByText('All done!')).toBeTruthy()
    expect(screen.getByText(/^You prayed for/).textContent).toBe('You prayed for 2 items today.')
    expect(prayedFor('Bob')).toEqual([YESTERDAY, NOW.getTime()])

    expect(vi.mocked(SyncBridge.mutateItem).mock.calls).toEqual([
      ['alice', { prayedFor: [YESTERDAY, NOW.getTime()] }],
      ['bob', { prayedFor: [YESTERDAY, NOW.getTime()] }],
    ])

    click('Back to Overview')
    expect(isOnOverview()).toBe(true)
    expect(checkboxFor('Alice').checked).toBe(true)
    expect(checkboxFor('Bob').checked).toBe(true)
  })

  it('continues from the first item not yet prayed for', () => {
    renderPrayerPage([
      person('Alice', { prayedFor: [EARLIER_TODAY] }),
      person('Bob'),
      person('Carol'),
    ])

    expect(startButton().textContent).toBe('Continue')
    fireEvent.click(startButton())

    expect(activeName()).toBe('Bob')
  })

  it("doesn't record a second prayer for an item already prayed for today", () => {
    renderPrayerPage([person('Alice', { prayedFor: [EARLIER_TODAY] }), person('Bob')])

    fireEvent.click(listRow('Alice'))
    click('Next item')
    expect(activeName()).toBe('Bob')
    expect(prayedFor('Alice')).toEqual([EARLIER_TODAY])

    click('Finish prayer')
    expect(screen.getByText(/^You prayed for/).textContent).toBe('You prayed for 2 items today.')
    expect(SyncBridge.mutateItem).toHaveBeenCalledTimes(1)
  })

  it('goes back an item at a time, then to the overview, without recording prayers', () => {
    renderPrayerPage([person('Alice'), person('Bob')])
    fireEvent.click(listRow('Bob'))

    click('Previous item')
    expect(activeName()).toBe('Alice')

    click('Previous item')
    expect(isOnOverview()).toBe(true)
    expect(screen.queryByRole('button', { name: 'Previous item' })).toBeNull()
    expect(SyncBridge.mutateItem).not.toHaveBeenCalled()
  })

  it('moves with the stepper', () => {
    renderPrayerPage([person('Alice'), person('Bob'), person('Carol')])

    fireEvent.click(getCy('prayer-step-2'))
    expect(activeName()).toBe('Carol')
    expect(stepStates()).toEqual(['complete', 'complete', 'active'])

    click('Go to prayer overview')
    expect(isOnOverview()).toBe(true)
    expect(button('Go to prayer overview').disabled).toBe(true)
    expect(SyncBridge.mutateItem).not.toHaveBeenCalled()
  })

  it('marks and unmarks the active item from its menu', async () => {
    renderPrayerPage([person('Alice'), person('Bob')])
    fireEvent.click(startButton())

    click('Open item menu')
    fireEvent.click(await screen.findByText('Mark as Prayed Today'))
    expect(prayedFor('Alice')).toEqual([YESTERDAY, NOW.getTime()])
    expect(activeName()).toBe('Alice')

    click('Open item menu')
    fireEvent.click(await screen.findByText('Unmark Prayed'))
    expect(prayedFor('Alice')).toEqual([YESTERDAY])
  })

  it('opens the edit drawer for the active item', () => {
    renderPrayerPage([person('Alice'), person('Bob')])
    fireEvent.click(listRow('Bob'))

    click('Edit item')

    expect(useAppStore.getState().drawer).toMatchObject({ item: 'bob', fromPrayerPage: true, open: true })
  })
})

describe('PrayerPage after finishing', () => {
  it('syncs, clears reminder notifications and snoozes reminders', () => {
    renderPrayerPage([person('Alice'), person('Bob')])

    fireEvent.click(startButton())
    click('Next item')
    expect(SyncBridge.flushSync).not.toHaveBeenCalled()
    expect(notificationClient.snoozeReminders).not.toHaveBeenCalled()
    expect(pushNotifications.clearReminderNotifications).not.toHaveBeenCalled()

    click('Finish prayer')
    expect(SyncBridge.flushSync).toHaveBeenCalledTimes(1)
    expect(notificationClient.snoozeReminders).toHaveBeenCalledExactlyOnceWith('test-account')
    expect(pushNotifications.clearReminderNotifications).toHaveBeenCalledTimes(1)
  })

  it("doesn't snooze reminders when that setting is off", () => {
    renderPrayerPage([person('Alice')], { autoSnoozeWhenCompleted: false })

    fireEvent.click(startButton())
    click('Finish prayer')

    expect(notificationClient.snoozeReminders).not.toHaveBeenCalled()
    expect(pushNotifications.clearReminderNotifications).toHaveBeenCalledTimes(1)
  })

  it('still finishes when syncing and snoozing fail, as when offline', async () => {
    vi.mocked(SyncBridge.flushSync).mockRejectedValue(new Error('offline'))
    vi.mocked(notificationClient.snoozeReminders).mockRejectedValue(new Error('offline'))
    vi.mocked(pushNotifications.clearReminderNotifications).mockRejectedValue(new Error('unsupported'))
    renderPrayerPage([person('Alice')])

    fireEvent.click(startButton())
    click('Finish prayer')
    await act(async () => { await Promise.resolve() })

    expect(screen.getByText(/^You prayed for/).textContent).toBe('You prayed for 1 item today.')
  })

  it('keeps praying for up to three more items at a time, until none are left', () => {
    renderPrayerPage(
      ['Alice', 'Bob', 'Carol', 'Dan', 'Erin'].map(name => person(name)),
      { prayerGoal: 1 },
    )
    fireEvent.click(startButton())
    click('Finish prayer')

    fireEvent.click(getCy('keep-praying'))
    expect(activeName()).toBe('Bob')
    expect(stepStates()).toEqual(['complete', 'active', 'pending', 'pending'])

    click('Next item')
    click('Next item')
    click('Finish prayer')
    fireEvent.click(getCy('keep-praying'))
    expect(activeName()).toBe('Erin')

    click('Finish prayer')
    expect(screen.getByText(/^You prayed for/).textContent).toBe('You prayed for 5 items today.')
    expect((getCy('keep-praying') as HTMLButtonElement).disabled).toBe(true)
    expect(startButton().disabled).toBe(true)
  })

  it('keeps praying from the overview, skipping items already prayed for', () => {
    renderPrayerPage(
      [
        person('Alice', { prayedFor: [EARLIER_TODAY] }),
        person('Bob', { prayedFor: [YESTERDAY, EARLIER_TODAY] }),
        person('Carol'),
      ],
      { prayerGoal: 1 },
    )

    expect(startButton().textContent).toBe('Keep Praying')
    fireEvent.click(startButton())

    expect(activeName()).toBe('Carol')
  })
})

describe('PrayerPage returning to the overview', () => {
  it('returns when the Prayer menu item is clicked on the page', async () => {
    const router = renderPrayerPage([person('Alice')])
    fireEvent.click(startButton())
    expect(activeName()).toBe('Alice')

    // What MainMenu does when the page is already open
    await act(() => router.navigate('/', { replace: true, state: { resetPrayerAt: Date.now() } }))

    expect(isOnOverview()).toBe(true)
  })

  it('returns when a new day starts, with everything to pray for again', () => {
    renderPrayerPage([person('Alice'), person('Bob')])
    fireEvent.click(startButton())
    click('Next item')
    expect(checkboxFor('Alice').checked).toBe(true)

    act(() => {
      vi.setSystemTime(new Date('2026-03-11T00:00:05'))
      vi.advanceTimersByTime(1000)
    })

    expect(isOnOverview()).toBe(true)
    expect(startButton().textContent).toBe('Start')
    expect(checkboxFor('Alice').checked).toBe(false)
  })
})
