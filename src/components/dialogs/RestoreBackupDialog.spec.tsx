import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as clientModule from '@vault/client'
import RestoreBackupDialog from './RestoreBackupDialog'
import { spyOnExports } from '../../utils/testUtils'
import { checkA11y } from '../../testUtils/axe'

const openBackupFile = vi.fn()
const onConfirm = vi.fn()
const PAYLOAD = { version: 2, metadata: { prayerGoal: 3 }, documents: { item: 'doc' } }

beforeEach(() => {
  vi.clearAllMocks()
  spyOnExports(clientModule, { openBackupFile })
})

function show() {
  return render(<RestoreBackupDialog open onClose={vi.fn()} onConfirm={onConfirm} />)
}

function chooseFile(contents = '{"file":1}') {
  const input = document.querySelector('input[type="file"]')!
  fireEvent.change(input, { target: { files: [new File([contents], 'backup.json', { type: 'application/json' })] } })
}

function restoreButton() {
  return screen.getByRole('button', { name: /^restore$/i }) as HTMLButtonElement
}

describe('RestoreBackupDialog', () => {
  it('restores a backup from this account without asking for a password', async () => {
    openBackupFile.mockResolvedValue(PAYLOAD)
    show()
    chooseFile()

    await waitFor(() => expect(restoreButton().disabled).toBe(false))
    expect(screen.queryByLabelText('Backup password')).toBeNull()
    fireEvent.click(restoreButton())
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith({
      version: 2, metadata: undefined, documents: PAYLOAD.documents,
    }))
  })

  it("asks for the password of another account's backup, and again if it's wrong", async () => {
    openBackupFile.mockImplementation(async (_file: unknown, password?: string) => {
      if (!password) throw new clientModule.BackupPasswordRequiredError()
      if (password !== 'right') throw new clientModule.IncorrectPasswordError()
      return PAYLOAD
    })
    const { baseElement } = show()
    chooseFile()

    const field = await screen.findByLabelText('Backup password')
    await checkA11y(baseElement as HTMLElement)
    expect(restoreButton().disabled).toBe(true)
    fireEvent.change(field, { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Open backup' }))
    await screen.findByText('Incorrect password for this backup')
    expect(restoreButton().disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('Backup password'), { target: { value: 'right' } })
    fireEvent.click(screen.getByRole('button', { name: 'Open backup' }))
    await waitFor(() => expect(restoreButton().disabled).toBe(false))
    expect(screen.queryByLabelText('Backup password')).toBeNull()
    expect(openBackupFile).toHaveBeenLastCalledWith({ file: 1 }, 'right')
  })

  it('rejects a file that is not JSON', async () => {
    show()
    chooseFile('nonsense')

    await screen.findByText('Invalid backup file format')
    expect(openBackupFile).not.toHaveBeenCalled()
  })
})
