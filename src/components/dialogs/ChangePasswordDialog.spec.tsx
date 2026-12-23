import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import type { ZxcvbnFactory } from '@zxcvbn-ts/core'
import * as vault from '@vault/client'
import * as passwordEstimator from 'src/utils/passwordEstimator'
import ChangePasswordDialog from './ChangePasswordDialog'
import { checkA11y } from '../../testUtils/axe'

describe('ChangePasswordDialog accessibility & behavior', () => {
  it('renders password fields and passes accessibility audits', async () => {
    const { container } = render(<ChangePasswordDialog open={true} onClose={() => {}} />)

    expect(screen.getByLabelText(/current password/i)).toBeDefined()
    expect(screen.getByLabelText(/^new password/i)).toBeDefined()
    expect(screen.getByLabelText(/confirm new password/i)).toBeDefined()

    await checkA11y(container)
  })

  it('handles input entry', () => {
    render(<ChangePasswordDialog open={true} onClose={() => {}} />)

    const currentInput = screen.getByLabelText(/current password/i)
    fireEvent.change(currentInput, { target: { value: 'OldPass123!' } })
    expect((currentInput as HTMLInputElement).value).toBe('OldPass123!')
  })

  it('needs the new password to have been scored', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    const changePassword = vi.spyOn(vault, 'changePassword').mockResolvedValue(undefined as never)
    vi.spyOn(passwordEstimator, 'getPasswordEstimator')
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockResolvedValue({
        check: () => ({ score: 4, feedback: { warning: '', suggestions: [] } }),
      } as unknown as ZxcvbnFactory)
    render(<ChangePasswordDialog open={true} onClose={() => {}} />)

    const newPassword = 'correct-horse-battery-staple'
    fireEvent.change(screen.getByLabelText(/current password/i), { target: { value: 'OldPass123!' } })
    fireEvent.change(screen.getByLabelText(/^new password/i), { target: { value: newPassword } })
    fireEvent.change(screen.getByLabelText(/confirm new password/i), { target: { value: newPassword } })
    const done = screen.getByRole<HTMLButtonElement>('button', { name: 'Done' })
    expect(done.disabled).toBe(true)

    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(done.disabled).toBe(true)
    fireEvent.keyDown(screen.getByLabelText(/confirm new password/i), { key: 'Enter' })
    fireEvent.click(done)
    expect(changePassword).not.toHaveBeenCalled()

    fireEvent.click(retry)
    await waitFor(() => expect(done.disabled).toBe(false))
    fireEvent.click(done)
    await waitFor(() => expect(changePassword).toHaveBeenCalledWith(expect.anything(), 'OldPass123!', newPassword))
  })
})
