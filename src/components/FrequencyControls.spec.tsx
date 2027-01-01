import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import FrequencyControls from './FrequencyControls'
import { ThemeProvider } from '@mui/material/styles'
import getTheme from '../theme'
import { useItem, useItemsByIds } from '../state/selectors'
import type { GroupItem } from '../shared/schemas/items'
import type { ItemId } from '@vault/shared'
import * as selectorsModule from '../state/selectors'
import { spyOnExports } from '../utils/testUtils'

const lightTheme = getTheme(false)

const renderWithTheme = (ui: React.ReactNode) => {
  return render(
    <ThemeProvider theme={lightTheme}>
      {ui}
    </ThemeProvider>
  )
}

beforeEach(() => {
  spyOnExports(selectorsModule, {
    useItem: vi.fn(),
    useItemsByIds: vi.fn(),
  })
})

describe('FrequencyControls', () => {
  const mockOnChange = vi.fn()
  const personId = 'p1' as ItemId

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useItemsByIds).mockReturnValue([])
    vi.mocked(useItem).mockReturnValue(undefined)
  })

  it('renders frequency picker for person', () => {
    renderWithTheme(
      <FrequencyControls
        id={personId}
        partOfGroups={[]}
        prayerFrequency="weekly"
        onChange={mockOnChange}
      />
    )

    // Check label
    expect(screen.getByText('Prayer Frequency')).toBeTruthy()
  })

  it('opens the prayer history from the last prayed date', async () => {
    const user = userEvent.setup()
    // Out of order, as after merging two devices' changes
    const prayedFor = [new Date(2024, 0, 5, 12).getTime(), new Date(2024, 0, 1, 12).getTime()]
    renderWithTheme(
      <FrequencyControls
        id={personId}
        prayerFrequency="weekly"
        prayedFor={prayedFor}
        partOfGroups={[]}
        onChange={mockOnChange}
      />
    )

    expect(screen.getByText('Last prayed for:')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    const date = new Date(prayedFor[0]).toLocaleDateString()
    await user.click(screen.getByRole('button', { name: `${date}, show prayer history` }))

    expect(screen.getByRole('dialog', { name: 'Prayer History' })).toBeTruthy()
    expect(screen.getAllByRole('listitem').map(day => day.textContent)).toEqual(['1', '5'])

    await user.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('has no history to open when never prayed for', () => {
    renderWithTheme(
      <FrequencyControls
        id={personId}
        prayerFrequency="weekly"
        prayedFor={[]}
        partOfGroups={[]}
        onChange={mockOnChange}
      />
    )

    expect(screen.getByText('never')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /prayer history/ })).toBeNull()
  })

  it('shows inherited frequency message when group frequency is higher', () => {
    const group: GroupItem = {
      id: 'g1' as ItemId,
      name: 'My Group',
      type: 'group',
      description: '',
      created: 0,
      archived: false,
      prayedFor: [],
      prayerFrequency: 'none',
      notes: [],
      members: [personId],
      memberPrayerFrequency: 'daily',
      memberPrayerTarget: 'one'
    }

    vi.mocked(useItemsByIds).mockReturnValue([group])

    renderWithTheme(
      <FrequencyControls
        id={personId}
        prayerFrequency="monthly"
        onChange={mockOnChange}
        partOfGroups={[group.id]}
      />
    )

    expect(screen.getByText(/As a member of/)).toBeTruthy()
    expect(screen.getByText('My Group')).toBeTruthy()
    expect(screen.getByText(/this person will be scheduled at least/)).toBeTruthy()
  })

  it('shows inherited frequency message with topic label when item is a topic', () => {
    const topicId = 't1' as ItemId
    const group: GroupItem = {
      id: 'g1' as ItemId,
      name: 'Topic Group',
      type: 'group',
      description: '',
      created: 0,
      archived: false,
      prayedFor: [],
      prayerFrequency: 'none',
      notes: [],
      members: [topicId],
      memberPrayerFrequency: 'daily',
      memberPrayerTarget: 'one',
    }

    vi.mocked(useItem).mockReturnValue({
      id: topicId,
      name: 'Topic 1',
      type: 'topic',
      description: '',
      created: 0,
      archived: false,
      prayedFor: [],
      prayerFrequency: 'monthly',
      notes: [],
    })
    vi.mocked(useItemsByIds).mockReturnValue([group])

    renderWithTheme(
      <FrequencyControls
        id={topicId}
        prayerFrequency="monthly"
        onChange={mockOnChange}
        partOfGroups={[group.id]}
      />
    )

    expect(screen.getByText(/this topic will be scheduled at least/)).toBeTruthy()
  })

  it('does not show inherited frequency message when not faster', () => {
    const group: GroupItem = {
      id: 'g1' as ItemId,
      name: 'Slow Group',
      type: 'group',
      description: '',
      created: 0,
      archived: false,
      prayedFor: [],
      prayerFrequency: 'none',
      notes: [],
      members: [personId],
      memberPrayerFrequency: 'monthly',
      memberPrayerTarget: 'one',
    }

    vi.mocked(useItemsByIds).mockReturnValue([group])

    renderWithTheme(
      <FrequencyControls
        id={personId}
        prayerFrequency="weekly"
        onChange={mockOnChange}
        partOfGroups={[group.id]}
      />
    )

    expect(screen.queryByText(/As a member of/)).toBeNull()
  })

  it('renders additional controls for groups', () => {
    const groupId = 'g1' as ItemId
    const groupProps = {
      memberPrayerFrequency: 'weekly',
      memberPrayerTarget: 'one',
      prayerFrequency: 'monthly',
    } as const

    renderWithTheme(
      <FrequencyControls
        id={groupId}
        {...groupProps}
        onChange={mockOnChange}
      />
    )

    expect(screen.getByText('Pray For')).toBeTruthy()
    expect(screen.getByText('How often')).toBeTruthy()
    expect(screen.getByText(/choose how often to pray for the group/)).toBeTruthy()
  })

  it('updates member prayer target for groups', async () => {
    const user = userEvent.setup()
    const groupId = 'g2' as ItemId
    const groupProps = {
      memberPrayerFrequency: 'weekly',
      memberPrayerTarget: 'one',
      prayerFrequency: 'monthly',
    } as const

    renderWithTheme(
      <FrequencyControls
        id={groupId}
        {...groupProps}
        onChange={mockOnChange}
      />
    )

    const targetSelect = screen.getByLabelText('Pray For')
    await user.click(targetSelect)
    await user.click(screen.getByText('Every group member'))

    expect(mockOnChange).toHaveBeenCalledWith({ memberPrayerTarget: 'all' })
  })
})
