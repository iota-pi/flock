import { fireEvent, render, screen } from '@testing-library/react'

import type { ItemId } from '@vault/shared'
import { SyncBridge } from 'src/app/vault/syncBridge'
import { __test__ as todayInternals } from 'src/hooks/useToday'
import type { Note, Occasion } from 'src/shared/schemas/items'
import { getBlankPerson } from 'src/state/items'
import { useAppStore } from 'src/state/store'
import FollowUpsSection from './FollowUpsSection'

const NOW = new Date('2026-03-10T09:00:00')

const note = (text: string, followUpDate?: string): Note => (
  { id: text, text, archived: false, time: 1, ...(followUpDate && { followUpDate }) }
)

function renderSection(notes: Note[], occasions?: Occasion[]) {
  const alice = { ...getBlankPerson('alice' as ItemId, false), name: 'Alice', notes, occasions }
  useAppStore.setState({ items: { [alice.id]: alice }, itemIds: [alice.id] })
  return render(<FollowUpsSection />)
}

const rows = () => [...document.querySelectorAll('[data-cy="follow-up"]')].map(row => row.textContent)
const checkbox = (text: string) => screen.getByRole<HTMLInputElement>('checkbox', { name: `Followed up: Alice, ${text}` })

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] })
  todayInternals.reset()
  vi.spyOn(SyncBridge, 'mutateItem').mockResolvedValue(undefined)
  useAppStore.setState(useAppStore.getInitialState(), true)
})

afterEach(() => {
  todayInternals.reset()
  vi.useRealTimers()
})

describe('FollowUpsSection', () => {
  it('shows nothing when there is nothing to follow up', () => {
    const { container } = renderSection([note('Plain'), note('Far off', '2026-06-01')])
    expect(container.childElementCount).toBe(0)
  })

  it('shows the first line of due notes and how late they are, with upcoming ones folded away', () => {
    renderSection([note('Surgery\nWard 3', '2026-03-05'), note('Exam', '2026-03-10'), note('Trip', '2026-03-11')])

    expect(rows()).toHaveLength(2)
    expect(rows()[0]).toMatch(/^AliceSurgery.+ · 5 days late$/)
    expect(rows()[1]).toBe('AliceExamToday')

    fireEvent.click(screen.getByRole('button', { name: 'Coming up (1)' }))
    expect(rows()[2]).toBe('AliceTripTomorrow')
  })

  it('marks a follow-up done and undoes it, saving every note', () => {
    renderSection([note('Plain'), note('Exam', '2026-03-10')])

    fireEvent.click(checkbox('Exam'))
    expect(checkbox('Exam').checked).toBe(true)
    expect(SyncBridge.mutateItem).toHaveBeenLastCalledWith('alice', {
      notes: [note('Plain'), { ...note('Exam', '2026-03-10'), followUpDone: NOW.getTime() }],
    })

    fireEvent.click(checkbox('Exam'))
    expect(checkbox('Exam').checked).toBe(false)
    expect(useAppStore.getState().items.alice.notes).toStrictEqual([note('Plain'), note('Exam', '2026-03-10')])
  })

  it('shows three to do at a time, bringing up the next as each is done', () => {
    renderSection(['A', 'B', 'C', 'D', 'E'].map(text => note(text, '2026-03-10')))
    expect(rows()).toHaveLength(3)

    fireEvent.click(checkbox('A'))
    expect(rows()).toHaveLength(4)

    fireEvent.click(screen.getByRole('button', { name: 'Show all (5)' }))
    expect(rows()).toHaveLength(5)
  })

  it('shows occasions before follow-ups, and mixes those coming up by date', () => {
    renderSection(
      [note('Exam', '2026-03-10'), note('Trip', '2026-03-12')],
      [
        { id: 'a', kind: 'birthday', date: '1986-03-10', repeats: 'yearly' },
        { id: 'b', kind: 'other', label: 'Baptism', date: '--03-11', repeats: 'yearly' },
        { id: 'c', kind: 'anniversary', date: '2016-03-13', repeats: 'yearly' },
      ],
    )
    fireEvent.click(screen.getByRole('button', { name: 'Coming up (3)' }))

    const allRows = [...document.querySelectorAll('[data-cy="occasion"], [data-cy="follow-up"]')]
    expect(allRows.map(row => row.textContent)).toEqual([
      'AliceBirthday · turns 40Today',
      'AliceExamToday',
      'AliceBaptismTomorrow',
      expect.stringContaining('AliceTrip'),
      expect.stringContaining('AliceAnniversary · 10 years'),
    ])
  })

  it('shows an occasion when there is nothing to follow up', () => {
    renderSection([], [{ id: 'a', kind: 'birthday', date: '--03-10', repeats: 'yearly' }])
    fireEvent.click(screen.getByText('Birthday'))

    expect(useAppStore.getState().drawer).toMatchObject({ item: 'alice', open: true, fromPrayerPage: true })
  })

  it('opens the item', () => {
    renderSection([note('Exam', '2026-03-10')])
    fireEvent.click(screen.getByText('Exam'))

    expect(useAppStore.getState().drawer).toMatchObject({ item: 'alice', open: true, fromPrayerPage: true })
  })
})
