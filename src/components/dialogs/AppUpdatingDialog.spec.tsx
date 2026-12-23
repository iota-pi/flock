import { act, render, screen } from '@testing-library/react'
import AppUpdatingDialog, { UPDATING_DIALOG_DELAY_MS } from './AppUpdatingDialog'
import { useAppStore } from '../../state/store'

describe('AppUpdatingDialog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useAppStore.setState({ appUpdateApplying: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    act(() => useAppStore.setState({ appUpdateApplying: false }))
  })

  const setApplying = (appUpdateApplying: boolean) => act(() => useAppStore.setState({ appUpdateApplying }))
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

  it('shows while an update is applied, and goes away if it stalls', () => {
    render(<AppUpdatingDialog />)
    setApplying(true)
    wait(UPDATING_DIALOG_DELAY_MS)
    expect(screen.getByRole('dialog', { name: 'Updating Flock…' })).toBeDefined()

    setApplying(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not flash up when the page is about to reload', () => {
    render(<AppUpdatingDialog />)
    setApplying(true)
    wait(UPDATING_DIALOG_DELAY_MS - 1)
    expect(screen.queryByRole('dialog')).toBeNull()

    setApplying(false)
    wait(UPDATING_DIALOG_DELAY_MS)
    setApplying(true)
    wait(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
