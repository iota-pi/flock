import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import type { ZxcvbnFactory } from '@zxcvbn-ts/core'
import type { MockInstance } from 'vitest'
import * as vault from '@vault/client'
import * as brokenBuild from 'src/app/brokenBuild'
import * as passwordEstimator from 'src/utils/passwordEstimator'
import { PENDING_MESSAGE_DELAY_MS } from '../PasswordCheckStatus'
import CreateAccountPage from './CreateAccount'

const PASSWORD = 'correct-horse-battery-staple'

function fakeEstimator(score: number) {
  return { check: () => ({ score, feedback: { warning: '', suggestions: [] } }) } as unknown as ZxcvbnFactory
}

describe('CreateAccountPage', () => {
  let load: MockInstance<typeof passwordEstimator.getPasswordEstimator>
  let createVaultAccount: MockInstance<typeof vault.createVaultAccount>
  let recover: MockInstance<typeof brokenBuild.recoverFromChunkLoadError>

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    load = vi.spyOn(passwordEstimator, 'getPasswordEstimator').mockResolvedValue(fakeEstimator(4))
    createVaultAccount = vi.spyOn(vault, 'createVaultAccount').mockResolvedValue('newaccount')
    recover = vi.spyOn(brokenBuild, 'recoverFromChunkLoadError').mockResolvedValue()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function renderWithPassword() {
    render(<MemoryRouter><CreateAccountPage /></MemoryRouter>)
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: PASSWORD } })
  }

  const getCreateButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Create Account' })

  function tryToSubmit() {
    const input = screen.getByLabelText<HTMLInputElement>('Password')
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.submit(input.form!)
    fireEvent.click(getCreateButton())
  }

  it('creates an account with a strong password', async () => {
    renderWithPassword()
    await waitFor(() => expect(getCreateButton().disabled).toBe(false))
    fireEvent.click(getCreateButton())
    await waitFor(() => expect(createVaultAccount).toHaveBeenCalledWith(PASSWORD))
  })

  it('creates an account when Enter is pressed in the password field', async () => {
    renderWithPassword()
    await waitFor(() => expect(getCreateButton().disabled).toBe(false))
    await userEvent.type(screen.getByLabelText('Password'), '{Enter}')
    await waitFor(() => expect(createVaultAccount).toHaveBeenCalledWith(PASSWORD))
    expect(createVaultAccount).toHaveBeenCalledTimes(1)
  })

  it('blocks a password that has not been scored yet, and says so only if it is slow', async () => {
    vi.useFakeTimers()
    let finishLoading!: (estimator: ZxcvbnFactory) => void
    load.mockReturnValue(new Promise(resolve => { finishLoading = resolve }))
    renderWithPassword()

    expect(getCreateButton().disabled).toBe(true)
    tryToSubmit()
    expect(createVaultAccount).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    act(() => { vi.advanceTimersByTime(PENDING_MESSAGE_DELAY_MS) })
    expect(screen.getByRole('status').textContent).toContain('Checking')

    await act(async () => finishLoading(fakeEstimator(4)))
    expect(screen.queryByRole('status')).toBeNull()
    expect(getCreateButton().disabled).toBe(false)
  })

  it('blocks sign-up when the dictionaries fail to load, until a retry works', async () => {
    load.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
    renderWithPassword()

    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByRole('alert').textContent).toContain('couldn\'t load')
    expect(getCreateButton().disabled).toBe(true)
    tryToSubmit()
    expect(createVaultAccount).not.toHaveBeenCalled()

    fireEvent.click(retry)
    await waitFor(() => expect(getCreateButton().disabled).toBe(false))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe(PASSWORD)
  })

  it('offers a reload if the retry fails too, and reloads only when clicked', async () => {
    load.mockRejectedValue(new TypeError('Failed to fetch dynamically imported module'))
    renderWithPassword()

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    const reload = await screen.findByRole('button', { name: 'Reload' })
    expect(screen.getByRole('alert').textContent).toContain('enter your password again')
    expect(recover).not.toHaveBeenCalled()

    fireEvent.click(reload)
    await waitFor(() => expect(recover).toHaveBeenCalledTimes(1))
  })
})
