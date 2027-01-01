import { act, fireEvent, render, screen } from '@testing-library/react'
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

  describe('with an action', () => {
    const offer = (onClick = vi.fn()) => {
      act(() => useAppStore.getState().setMessage({ message: 'Alice archived', action: { label: 'Undo', onClick } }))
      return onClick
    }

    it('runs the action once and closes', () => {
      render(<GeneralMessage />)
      const undo = offer()
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      act(() => vi.advanceTimersByTime(1000))
      expect(undo).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('shows the same text again as a new offer, with its full time', () => {
      render(<GeneralMessage />)
      const first = offer()
      act(() => vi.advanceTimersByTime(6000))
      const second = offer()
      act(() => vi.advanceTimersByTime(7000))

      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)
    })

    it('stays when something else is clicked, and can be closed', () => {
      render(<GeneralMessage />)
      offer()
      act(() => vi.advanceTimersByTime(100))
      fireEvent.click(document.body)
      act(() => vi.advanceTimersByTime(1000))
      expect(screen.getAllByRole('alert')).toHaveLength(1)

      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      act(() => vi.advanceTimersByTime(1000))
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })
})
