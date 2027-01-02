import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { settleLazyLoads } from 'src/utils/lazy'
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
  const router = createMemoryRouter([
    { path: '/', element: <PrayerPage /> },
    { path: '/other', element: null },
  ])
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
const rowName = (row: HTMLElement) => row.querySelector('.MuiListItemText-primary')!.textContent
const listedNames = () => listRows().map(rowName)
const listRow = (name: string) => listRows().find(row => rowName(row) === name)!
const checkboxFor = (name: string) => within(listRow(name)).getByRole<HTMLInputElement>('checkbox')

/** Changes an item as sync or the edit drawer would */
function updatePerson(name: string, changes: Partial<PersonItem>) {
  act(() => useAppStore.getState().optimisticUpdateItem(name.toLowerCase(), changes))
}

async function archiveActiveItem() {
  click('Open item menu')
  fireEvent.click(await screen.findByText('Archive'))
}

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

describe('PrayerPage for a new user', () => {
  const synced = { lastSyncedAt: NOW.getTime(), pendingItems: 0, quarantinedItems: 0, stuckItems: {} }
  const items = () => Object.values(useAppStore.getState().items)

  beforeEach(() => {
    vi.spyOn(SyncBridge, 'createItem').mockResolvedValue(undefined)
    vi.spyOn(SyncBridge, 'storeItems').mockResolvedValue(true)
    useAppStore.setState({ syncProgress: synced })
  })

  it('offers ways to add people in place of an empty schedule', () => {
    renderPrayerPage([])

    expect(button('Add someone to pray for')).toBeTruthy()
    expect(button('Import from CSV')).toBeTruthy()
    expect(screen.queryByText(/^Daily Goal/)).toBeNull()
    expect(startButton()).toBeNull()
  })

  it("waits until this device has synced, as the account's items may be on their way", () => {
    useAppStore.setState({ syncProgress: { ...synced, lastSyncedAt: null } })
    renderPrayerPage([])
    expect(screen.queryByText('Add someone to pray for')).toBeNull()

    act(() => useAppStore.setState({ syncProgress: synced }))
    expect(button('Add someone to pray for')).toBeTruthy()
  })

  it('is not shown to someone who has people but no one scheduled', () => {
    renderPrayerPage([person('Alice', { prayerFrequency: 'none' })])
    expect(screen.queryByText('Add someone to pray for')).toBeNull()
  })

  it.each([
    { metadata: {}, expected: 'weekly' },
    { metadata: { defaultPrayerFrequency: { person: 'none' } }, expected: 'weekly' },
    { metadata: { defaultPrayerFrequency: { person: 'monthly' } }, expected: 'monthly' },
  ] as const)('opens a new person, to be prayed for $expected', async ({ metadata, expected }) => {
    renderPrayerPage([], metadata)
    await act(async () => click('Add someone to pray for'))

    expect(items()).toMatchObject([
      { id: useAppStore.getState().drawer!.item, type: 'person', prayerFrequency: expected },
    ])

    // Closed without a name, then opened again
    const id = useAppStore.getState().drawer!.item!
    act(() => useAppStore.getState().removeDrawer())
    click('Add someone to pray for')
    expect(useAppStore.getState().drawer?.item).toBe(id)
    expect(items()).toHaveLength(1)

    act(() => useAppStore.getState().optimisticUpdateItem(id, { name: 'Alice' }))
    expect(screen.queryByText('Add someone to pray for')).toBeNull()
    expect(screen.getByText(/^Daily Goal/).textContent).toBe('Daily Goal: 0 / 1')
    expect(listedNames()).toEqual(['Alice'])
  })

  it('imports people to pray for one a day', async () => {
    renderPrayerPage([])
    click('Import from CSV')
    await act(settleLazyLoads)
    expect(screen.getByText('Import People from CSV')).toBeTruthy()
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(['Name\nAlice\nBob\nCarol'], 'people.csv', { type: 'text/csv' })] },
    })
    await screen.findByText(/one of them to pray for each day/)
    click('Import')

    await waitFor(() => expect(screen.queryByText('Import People from CSV')).toBeNull())
    expect(screen.getByText(/^Daily Goal/).textContent).toBe('Daily Goal: 0 / 1')
    expect(listedNames()).toEqual(['Alice'])
    expect(startButton().disabled).toBe(false)
  })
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

  it('shows follow-ups below the prayer list', () => {
    const note = { id: 'n1', text: 'Exam', archived: false, time: 1, followUpDate: '2026-03-10' }
    renderPrayerPage([person('Alice', { notes: [note] })])

    const position = listRow('Alice').compareDocumentPosition(getCy('follow-ups'))
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('gives follow-ups more room once prayer is finished', () => {
    const note = { id: 'n1', text: 'Exam', archived: false, time: 1, followUpDate: '2026-03-10' }
    renderPrayerPage([person('Alice', { notes: [note] })])
    expect(getComputedStyle(getCy('follow-ups')).maxHeight).toBe('33%')

    fireEvent.click(checkboxFor('Alice'))
    expect(getComputedStyle(getCy('follow-ups')).maxHeight).toBe('50%')
  })

  it('shows follow-ups on the finished page', () => {
    const note = { id: 'n1', text: 'Exam', archived: false, time: 1, followUpDate: '2026-03-10' }
    renderPrayerPage([person('Alice', { notes: [note] })])
    click('Start')
    click('Finish prayer')

    const finishedPage = screen.getByText('All done!').parentElement!.parentElement!
    expect(within(finishedPage).getByRole('checkbox', { name: 'Followed up: Alice, Exam' })).toBeTruthy()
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

describe('PrayerPage with people due by a date', () => {
  const birthday = { occasions: [{ id: 'o1', kind: 'birthday', date: '1986-03-10', repeats: 'yearly' }] }
  const followUp = (followUpDate: string) => ({
    notes: [{ id: 'n1', text: 'Exam', archived: false, time: 1, followUpDate }],
  })
  const dueToday = followUp('2026-03-10')
  const goalText = () => screen.getByText(/^Daily Goal:/).textContent

  it('puts them first within the goal, with the reason', () => {
    renderPrayerPage([
      person('Alice'),
      person('Bob'),
      person('Yan', { prayerFrequency: 'none', ...dueToday }),
      person('Zoe', { prayerFrequency: 'none', description: 'Friend', ...birthday }),
    ], { prayerGoal: 3 })

    expect(listedNames()).toEqual(['Zoe', 'Yan', 'Alice'])
    expect(listRow('Zoe').textContent).toBe('ZoeBirthday · turns 40 · today')
    expect(listRow('Yan').textContent).toBe('YanFollow up: Exam')
    expect(goalText()).toBe('Daily Goal: 0 / 3')

    click('Start')
    expect(activeName()).toBe('Zoe')
    expect(getCy('due-reason').textContent).toBe('Birthday · turns 40 · today')
  })

  it('lists them all when there are more than the goal, or nothing else to pray for', () => {
    renderPrayerPage([
      person('Yan', { prayerFrequency: 'none', ...dueToday }),
      person('Zoe', { prayerFrequency: 'none', ...birthday }),
    ])

    expect(listedNames()).toEqual(['Zoe', 'Yan'])
    expect(goalText()).toBe('Daily Goal: 0 / 2')
    expect(startButton().disabled).toBe(false)
  })

  it("isn't finished by praying for others instead", () => {
    renderPrayerPage([
      person('Alice', { prayedFor: [EARLIER_TODAY] }),
      person('Zoe', birthday),
    ], { prayerGoal: 1 })
    expect(getComputedStyle(getCy('follow-ups')).maxHeight).toBe('33%')

    fireEvent.click(checkboxFor('Zoe'))
    expect(getComputedStyle(getCy('follow-ups')).maxHeight).toBe('50%')
  })

  it('keeps someone in the session, and no one extra, when their follow-up is moved', () => {
    renderPrayerPage([
      person('Alice'),
      person('Bob'),
      person('Yan', { prayerFrequency: 'none', ...dueToday }),
    ], { prayerGoal: 2 })
    click('Start')
    expect(activeName()).toBe('Yan')

    updatePerson('Yan', followUp('2026-03-17'))
    expect(activeName()).toBe('Yan')
    expect(stepStates()).toEqual(['active', 'pending'])

    click('Next item')
    expect(prayedFor('Yan')).toEqual([YESTERDAY, NOW.getTime()])
    expect(activeName()).toBe('Alice')
    click('Finish prayer')
    click('Back to Overview')
    expect(listedNames()).toEqual(['Yan', 'Alice'])
  })

  it('drops someone not yet prayed for when their follow-up is moved outside a session', () => {
    renderPrayerPage([
      person('Alice'),
      person('Yan', { prayerFrequency: 'none', ...dueToday }),
    ], { prayerGoal: 1 })
    expect(listedNames()).toEqual(['Yan'])

    updatePerson('Yan', followUp('2026-03-17'))
    expect(listedNames()).toEqual(['Alice'])
  })

  it('leaves the schedule alone when the setting is off', () => {
    renderPrayerPage([person('Alice'), person('Zoe', birthday)], { prayerGoal: 1, prayForDates: false })

    expect(listedNames()).toEqual(['Alice'])
    expect(getCy('follow-ups').textContent).toContain('Zoe')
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

describe('PrayerPage when the schedule changes during a session', () => {
  it('returns to the overview when the last item is archived with others still to pray for', async () => {
    renderPrayerPage([person('Alice'), person('Bob')])
    fireEvent.click(listRow('Bob'))

    await archiveActiveItem()

    expect(isOnOverview()).toBe(true)
    expect(listedNames()).toEqual(['Alice'])
    fireEvent.click(startButton())
    expect(activeName()).toBe('Alice')
  })

  it('finishes when the last item is archived and the rest have been prayed for', async () => {
    renderPrayerPage([person('Alice'), person('Bob')])
    fireEvent.click(startButton())
    click('Next item')

    await archiveActiveItem()

    expect(activeName()).toBeUndefined()
    expect(screen.getByText('All done!')).toBeTruthy()
    expect(screen.getByText(/^You prayed for/).textContent).toBe('You prayed for 1 item today.')
    expect(useAppStore.getState().current.type).toBe('finished')
  })

  it('moves on to the next item when the active one is archived', async () => {
    renderPrayerPage([person('Alice'), person('Bob'), person('Carol')])
    fireEvent.click(listRow('Bob'))

    await archiveActiveItem()

    expect(activeName()).toBe('Carol')
    expect(stepStates()).toEqual(['complete', 'active'])
    // Bringing Bob back doesn't move the session again
    updatePerson('Bob', { archived: false })
    expect(activeName()).toBe('Carol')
  })

  it('moves on to an item that enters the goal when the last one is archived', async () => {
    renderPrayerPage([person('Alice'), person('Bob'), person('Carol')], { prayerGoal: 2 })
    fireEvent.click(listRow('Bob'))

    await archiveActiveItem()

    expect(activeName()).toBe('Carol')
  })

  it('stays on the active item when the schedule reorders', () => {
    renderPrayerPage([person('Alice'), person('Bob'), person('Carol')])
    fireEvent.click(listRow('Bob'))

    // No longer due, so it goes to the end of the schedule
    updatePerson('Alice', { prayerFrequency: 'weekly' })

    expect(activeName()).toBe('Bob')
    expect(stepStates()).toEqual(['complete', 'active', 'pending'])
    click('Next item')
    expect(activeName()).toBe('Carol')
    expect(prayedFor('Bob')).toEqual([YESTERDAY, NOW.getTime()])
  })

  it('stays on the active item, with the rest still to come, when it drops out of the goal', () => {
    renderPrayerPage([person('Alice'), person('Bob'), person('Carol')], { prayerGoal: 2 })
    fireEvent.click(startButton())

    updatePerson('Alice', { prayerFrequency: 'weekly' })

    expect(listedNames()).toEqual(['Bob', 'Carol'])
    expect(activeName()).toBe('Alice')
    click('Next item')
    expect(prayedFor('Alice')).toEqual([YESTERDAY, NOW.getTime()])
    expect(activeName()).toBe('Bob')
    click('Next item')
    expect(activeName()).toBe('Carol')
    click('Finish prayer')
    expect(screen.getByText('All done!')).toBeTruthy()
  })
})

describe('PrayerPage after Keep Praying', () => {
  async function keepPraying(metadata: AccountMetadata) {
    const router = renderPrayerPage([person('Alice'), person('Bob'), person('Carol')], metadata)
    fireEvent.click(startButton())
    click('Finish prayer')
    fireEvent.click(getCy('keep-praying'))
    expect(activeName()).toBe('Bob')
    return router
  }

  it('returns to the same item and list after visiting another page', async () => {
    const router = await keepPraying({ prayerGoal: 1 })

    await act(() => router.navigate('/other'))
    expect(getCy('start-prayer')).toBeNull()
    await act(() => router.navigate('/'))

    expect(activeName()).toBe('Bob')
    expect(stepStates()).toEqual(['complete', 'active', 'pending'])
    click('Next item')
    click('Finish prayer')
    expect(screen.getByText(/^You prayed for/).textContent).toBe('You prayed for 3 items today.')
  })

  it('returns to the goal when the goal is changed or a new day starts', async () => {
    await keepPraying({ prayerGoal: 1 })
    click('Go to prayer overview')
    expect(listedNames()).toEqual(['Alice', 'Bob', 'Carol'])

    act(() => useAppStore.getState().updateMetadata({ prayerGoal: 2 }))
    expect(listedNames()).toEqual(['Alice', 'Bob'])

    fireEvent.click(startButton())
    click('Finish prayer')
    fireEvent.click(getCy('keep-praying'))
    expect(activeName()).toBe('Carol')
    act(() => {
      vi.setSystemTime(new Date('2026-03-11T00:00:05'))
      vi.advanceTimersByTime(1000)
    })
    // Carol wasn't prayed for yesterday, so is now the most overdue
    expect(listedNames()).toEqual(['Carol', 'Alice'])
  })

  it('keeps the longer list when archiving an item lowers the natural goal', () => {
    renderPrayerPage([
      ...['Alice', 'Bob', 'Carol'].map(name => person(name, { prayerFrequency: 'weekly' })),
      person('Dan', { prayedFor: [EARLIER_TODAY] }),
    ])
    expect(screen.getByText(/^Daily Goal:/).textContent).toBe('Daily Goal: 1 / 2')
    fireEvent.click(listRow('Alice'))
    click('Finish prayer')
    fireEvent.click(getCy('keep-praying'))
    expect(activeName()).toBe('Bob')

    updatePerson('Dan', { archived: true })

    expect(screen.getByText(/^Daily Goal:/).textContent).toMatch(/ \/ 1$/)
    expect(activeName()).toBe('Bob')
    expect(listedNames()).toEqual(['Alice', 'Bob', 'Carol'])
  })

  it('offers to undo archiving the active item, without moving the session', async () => {
    renderPrayerPage([person('Alice'), person('Bob'), person('Carol')])
    fireEvent.click(listRow('Bob'))

    await archiveActiveItem()
    const { message } = useAppStore.getState()
    expect(message?.message).toBe('Bob archived')

    act(() => message?.action?.onClick())
    expect(useAppStore.getState().items.bob.archived).toBe(false)
    expect(activeName()).toBe('Carol')
  })
})
