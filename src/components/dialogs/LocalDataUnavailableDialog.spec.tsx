import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import LocalDataUnavailableDialog from './LocalDataUnavailableDialog'
import { useAppStore } from '../../state/store'
import { SyncBridge } from '../../app/vault/syncBridge'
import * as syncBridgeModule from '../../app/vault/syncBridge'
import { spyOnExports } from '../../utils/testUtils'

beforeEach(() => {
  spyOnExports(syncBridgeModule, {
    SyncBridge: {
      initialize: vi.fn().mockResolvedValue(undefined),
      discardLocalDataAndRestart: vi.fn().mockResolvedValue(undefined),
    },
  })
})

describe('LocalDataUnavailableDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    act(() => {
      useAppStore.setState({ account: 'account-1', loggedIn: true, localDataUnavailable: null, message: null })
    })
  })

  function show(unpushedChanges: number) {
    act(() => {
      useAppStore.setState({ localDataUnavailable: { unpushedChanges } })
    })
    render(<LocalDataUnavailableDialog />)
  }

  it('stays hidden while local data opens', () => {
    render(<LocalDataUnavailableDialog />)
    expect(screen.queryByText(/data can.t be opened/i)).toBeNull()
  })

  it('tries starting sync again', async () => {
    show(0)

    fireEvent.click(screen.getByRole('button', { name: /try again/i }))

    await waitFor(() => {
      expect(SyncBridge.initialize).toHaveBeenCalledWith('account-1')
    })
    expect(useAppStore.getState().localDataUnavailable).toBeNull()
  })

  it('discards local data only after the user confirms, saying what would be lost', async () => {
    show(3)

    fireEvent.click(screen.getByRole('button', { name: /discard local data/i }))
    expect(SyncBridge.discardLocalDataAndRestart).not.toHaveBeenCalled()
    expect(screen.getByText(/3 changes made on this device haven't been synced/i)).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: /discard and download/i }))

    await waitFor(() => {
      expect(SyncBridge.discardLocalDataAndRestart).toHaveBeenCalledWith('account-1')
    })
  })

  it('says when nothing would be lost', () => {
    show(0)

    fireEvent.click(screen.getByRole('button', { name: /discard local data/i }))

    expect(screen.getByText(/nothing will be lost/i)).toBeDefined()
  })

  describe('when an action fails', () => {
    function cleanupError() {
      const error = new Error('Failed to clear local data: Automerge IndexedDB')
      error.name = 'LocalDataCleanupError'
      return error
    }

    /** Confirms a discard, which stays in progress until the returned function settles it */
    function startDiscard() {
      const discard = Promise.withResolvers<void>()
      vi.mocked(SyncBridge.discardLocalDataAndRestart).mockReturnValue(discard.promise)
      fireEvent.click(screen.getByRole('button', { name: /discard local data/i }))
      fireEvent.click(screen.getByRole('button', { name: /discard and download/i }))
      return (error?: Error) => act(async () => {
        if (error) discard.reject(error)
        else discard.resolve()
      })
    }

    it('offers the choice again, with the error, when the data could not be deleted', async () => {
      show(3)
      const settle = startDiscard()
      expect(useAppStore.getState().localDataUnavailable).toBeNull()

      await settle(cleanupError())

      expect(useAppStore.getState().message).toEqual({
        severity: 'error',
        message: 'Failed to clear local data: Automerge IndexedDB',
      })
      expect(screen.getByRole('button', { name: /try again/i })).toHaveProperty('disabled', false)
      fireEvent.click(screen.getByRole('button', { name: /discard local data/i }))
      expect(screen.getByText(/3 changes made on this device haven't been synced/i)).toBeDefined()
    })

    it('stays closed after a discard that works', async () => {
      show(3)
      await startDiscard()()

      expect(useAppStore.getState().localDataUnavailable).toBeNull()
      expect(useAppStore.getState().message).toBeNull()
    })

    it('stays closed when only the start after the discard failed, since that is retried', async () => {
      show(3)
      await startDiscard()(new Error('Worker failed'))

      expect(useAppStore.getState().localDataUnavailable).toBeNull()
      expect(useAppStore.getState().message?.message).toBe('Worker failed')
    })

    it('stays closed when trying again fails, since that is retried', async () => {
      vi.mocked(SyncBridge.initialize).mockRejectedValue(new Error('Worker failed'))
      show(3)
      fireEvent.click(screen.getByRole('button', { name: /try again/i }))

      await waitFor(() => {
        expect(useAppStore.getState().message?.message).toBe('Worker failed')
      })
      expect(useAppStore.getState().localDataUnavailable).toBeNull()
    })

    it('keeps a newer report that arrived during the discard', async () => {
      show(3)
      const settle = startDiscard()
      act(() => useAppStore.getState().setLocalDataUnavailable({ unpushedChanges: 5 }))

      await settle(cleanupError())

      expect(useAppStore.getState().localDataUnavailable).toEqual({ unpushedChanges: 5 })
    })

    it.each([
      ['logged out', { loggedIn: false }],
      ['switched account', { account: 'account-2' }],
    ])('stays closed if the user has %s since', async (_, auth) => {
      show(3)
      const settle = startDiscard()
      act(() => useAppStore.getState().updateAuth(auth))

      await settle(cleanupError())

      expect(useAppStore.getState().localDataUnavailable).toBeNull()
    })

    it('closes if a logout finishes just after it was offered again', async () => {
      show(3)
      await startDiscard()(cleanupError())
      expect(useAppStore.getState().localDataUnavailable).toEqual({ unpushedChanges: 3 })

      act(() => useAppStore.getState().updateAuth({ loggedIn: false }))

      expect(useAppStore.getState().localDataUnavailable).toBeNull()
    })
  })
})
