import { act, fireEvent, render, screen } from '@testing-library/react'
import AppUpdatedSnackbar, { UPDATED_MESSAGE_MS } from './AppUpdatedSnackbar'
import { useAppStore } from '../state/store'

describe('AppUpdatedSnackbar', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useAppStore.setState({ appUpdateNotice: null })
  })

  afterEach(() => {
    vi.useRealTimers()
    act(() => useAppStore.setState({ appUpdateNotice: null }))
  })

  it.each([
    ['updated', 'Flock was updated.'],
    ['forced', 'Flock had to update to keep working.'],
    ['forcedLock', 'Flock had to update to keep working, so it locked.'],
  ] as const)('explains a reload (%s), then goes away', (appUpdateNotice, message) => {
    render(<AppUpdatedSnackbar />)
    expect(screen.queryByRole('status')).toBeNull()

    act(() => useAppStore.setState({ appUpdateNotice }))
    expect(screen.getByRole('status').textContent).toBe(message)

    act(() => { vi.advanceTimersByTime(UPDATED_MESSAGE_MS) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('stays while the user starts logging in, but can be closed', () => {
    useAppStore.setState({ appUpdateNotice: 'updated' })
    render(<AppUpdatedSnackbar />)
    act(() => { vi.advanceTimersByTime(10) })
    fireEvent.click(document.body)
    expect(screen.getByRole('status')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: /close/i }))
    expect(screen.queryByRole('status')).toBeNull()
  })
})
