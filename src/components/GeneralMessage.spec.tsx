import { act, render, screen } from '@testing-library/react'
import GeneralMessage from './GeneralMessage'
import { storeSink } from '../app/vault/syncBridge'
import { useAppStore } from '../state/store'

describe('GeneralMessage', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useAppStore.setState({ message: null, isQuotaExceeded: false })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows repeated failures as one message, which still closes on time', () => {
    render(<GeneralMessage />)
    const fail = () => act(() => storeSink.onMutationFailed?.({ mutationType: 'edit' }))

    fail()
    act(() => vi.advanceTimersByTime(3000))
    fail()
    fail()
    expect(screen.getAllByRole('alert')).toHaveLength(1)

    act(() => vi.advanceTimersByTime(3500))
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.queryByRole('alert')).toBeNull()

    // Edits that go on failing are reported again
    fail()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })
})
