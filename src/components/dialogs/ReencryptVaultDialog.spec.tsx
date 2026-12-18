import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getActiveKeyVersion, reencryptAllItems, resumeReencryption } from '@vault/client'
import * as clientModule from '@vault/client'
import ReencryptVaultDialog from './ReencryptVaultDialog'
import { checkA11y } from '../../testUtils/axe'
import { spyOnExports } from '../../utils/testUtils'

const DONE = { succeeded: [], failed: [] }

beforeEach(() => {
  spyOnExports(clientModule, {
    getActiveKeyVersion: vi.fn().mockReturnValue('2'),
    reencryptAllItems: vi.fn().mockResolvedValue(DONE),
    resumeReencryption: vi.fn().mockResolvedValue(DONE),
  })
})

describe('ReencryptVaultDialog accessibility', () => {
  it('has no accessibility violations when open', async () => {
    const { container } = render(
      <ReencryptVaultDialog open={true} onClose={() => {}} />,
    )

    await checkA11y(container)
  })
})

describe('ReencryptVaultDialog retry', () => {
  const failAfterRotating = async () => {
    vi.mocked(getActiveKeyVersion).mockReturnValue('3')
    throw new Error('Network error')
  }

  it('resumes without rotating again once the key has rotated', async () => {
    vi.mocked(reencryptAllItems).mockImplementationOnce(failAfterRotating)
    const onClose = vi.fn()
    render(<ReencryptVaultDialog open={true} onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(reencryptAllItems).toHaveBeenCalledTimes(1)
    expect(resumeReencryption).toHaveBeenCalledTimes(1)
  })

  it('rotates on a retry when the first try stopped before rotating', async () => {
    vi.mocked(reencryptAllItems).mockRejectedValueOnce(new Error('Key rotation failed'))
    const onClose = vi.fn()
    render(<ReencryptVaultDialog open={true} onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(reencryptAllItems).toHaveBeenCalledTimes(2)
    expect(resumeReencryption).not.toHaveBeenCalled()
  })

  it('rotates again when reopened, as after another password change', async () => {
    vi.mocked(reencryptAllItems).mockImplementationOnce(failAfterRotating)
    const onClose = vi.fn()
    render(<ReencryptVaultDialog open={true} onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await screen.findByRole('button', { name: 'Retry' })
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }))

    await waitFor(() => expect(reencryptAllItems).toHaveBeenCalledTimes(2))
    expect(resumeReencryption).not.toHaveBeenCalled()
  })
})
