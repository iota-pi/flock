import { render, screen, within } from '@testing-library/react'
import PrayerHistoryDialog from './PrayerHistoryDialog'
import { checkA11y } from '../../testUtils/axe'

function renderHistory(...dates: Date[]) {
  return render(<PrayerHistoryDialog onClose={() => {}} open prayedFor={dates.map(Number)} />)
}

describe('PrayerHistoryDialog', () => {
  it('lists the days prayed on under each year and month, and passes accessibility audits', async () => {
    const { baseElement } = renderHistory(
      new Date(2024, 10, 5),
      new Date(2025, 0, 9),
      new Date(2025, 2, 3),
      new Date(2025, 2, 10),
    )

    const dialog = screen.getByRole('dialog', { name: 'Prayer History' })
    const since = new Date(2024, 10, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
    expect(within(dialog).getByText(`4 days · since ${since}`)).toBeTruthy()
    expect(within(dialog).getAllByRole('heading', { level: 3 }).map(e => e.textContent)).toEqual(['2025', '2024'])

    const days = [...dialog.querySelectorAll('dd')]
      .map(month => [...month.querySelectorAll('li')].map(day => day.textContent))
    expect(days).toEqual([['3', '10'], ['9'], ['5']])

    await checkA11y(baseElement)
  })

  it('shows only the count for one day', () => {
    renderHistory(new Date(2025, 2, 3))

    expect(screen.getByText('1 day')).toBeTruthy()
  })

  it('marks only today', () => {
    const now = new Date()
    renderHistory(new Date(now.getFullYear() - 1, now.getMonth(), 1), now)

    const marked = screen.getAllByRole('listitem').filter(day => day.getAttribute('aria-current') === 'date')
    expect(marked.map(day => day.textContent)).toEqual([String(now.getDate())])
  })
})
