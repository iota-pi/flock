import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import PrayerReminderSnackbar from './PrayerReminderSnackbar'
import { SyncBridge } from '../app/vault/syncBridge'
import { useAppStore } from '../state/store'

function Path() {
  return <div data-testid="path">{useLocation().pathname}</div>
}

describe('PrayerReminderSnackbar', () => {
  beforeEach(() => {
    act(() => useAppStore.setState({ account: 'acct-1', displaced: false, prayerReminderTarget: '/people' }))
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <PrayerReminderSnackbar />
        <Path />
      </MemoryRouter>,
    )
  })

  afterEach(() => {
    act(() => useAppStore.setState({ account: '', displaced: false, prayerReminderTarget: null }))
  })

  it("opens the reminder's page", () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pray' }))
    expect(screen.getByTestId('path').textContent).toBe('/people')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('can be dismissed', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.getByTestId('path').textContent).toBe('/settings')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('takes the account back from another tab when opened', () => {
    const takeOver = vi.spyOn(SyncBridge, 'takeOverHere').mockResolvedValue(undefined as never)
    act(() => useAppStore.setState({ displaced: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Pray' }))
    expect(takeOver).toHaveBeenCalledWith('acct-1')
    expect(useAppStore.getState().displaced).toBe(false)
  })
})
