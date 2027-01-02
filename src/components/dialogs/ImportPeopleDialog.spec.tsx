import { fireEvent, render, screen } from '@testing-library/react'
import ImportPeopleDialog from './ImportPeopleDialog'
import { getBlankPerson, type Item } from '../../state/items'

function getPerson(name: string): Item {
  return { ...getBlankPerson(), name }
}

function renderDialog(existingPeople: Item[] = []) {
  const onConfirm = vi.fn<(items: Item[]) => void>()
  render(
    <ImportPeopleDialog
      existingPeople={existingPeople}
      onClose={() => {}}
      onConfirm={onConfirm}
      open
      prayerFrequency="weekly"
    />,
  )
  return onConfirm
}

function upload(csv: string) {
  const input = document.querySelector('input[type="file"]')!
  fireEvent.change(input, {
    target: { files: [new File([csv], 'people.csv', { type: 'text/csv' })] },
  })
}

function getImportButton() {
  return screen.getByRole<HTMLButtonElement>('button', { name: 'Import' })
}

describe('ImportPeopleDialog', () => {
  it('has nothing to import until a file is chosen', () => {
    renderDialog()
    expect(getImportButton().disabled).toBe(true)
  })

  it('imports the new people and says who is skipped', async () => {
    const onConfirm = renderDialog([getPerson('Bob')])
    upload('First name,Last name\nJane,Smith\nBob,')

    expect(await screen.findByText('Ready to import 1 person from CSV')).toBeDefined()
    expect(screen.getByText(/^1 person with the same name .* will be skipped: Bob$/)).toBeDefined()

    fireEvent.click(getImportButton())
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm.mock.calls[0][0]).toMatchObject([
      { type: 'group' },
      { type: 'person', name: 'Jane Smith', prayerFrequency: 'weekly' },
    ])
  })

  it('has nothing to import when everyone already exists', async () => {
    renderDialog(['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(getPerson))
    upload('Name\nA\nB\nC\nD\nE\nF\nG')

    expect(await screen.findByText('Everyone in this file is already in Flock')).toBeDefined()
    expect(screen.getByText(/skipped: A, B, C, D, E and 2 more$/)).toBeDefined()
    expect(getImportButton().disabled).toBe(true)
  })

  it('adds birthdays to people who already exist, and says which are left out', async () => {
    const onConfirm = renderDialog([getPerson('Bob'), getPerson('Jane')])
    upload('Name,Birthday\nBob,1990-03-14\nJane,03/04/1990')

    expect(await screen.findByText('Ready to add 1 birthday from CSV')).toBeDefined()
    expect(screen.getByText(/will be given a birthday: Bob$/)).toBeDefined()
    expect(screen.getByText(/will be left out.*: Jane$/)).toBeDefined()

    fireEvent.click(getImportButton())
    expect(onConfirm.mock.calls[0][0]).toMatchObject([{ name: 'Bob', occasions: [{ date: '1990-03-14' }] }])
  })

  it('reports a file it cannot read', async () => {
    renderDialog()
    upload('Name\n"Jane')

    expect(await screen.findByText(/could not be read as CSV/)).toBeDefined()
    expect(getImportButton().disabled).toBe(true)
  })
})
