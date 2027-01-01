import { fireEvent, render, screen, within } from '@testing-library/react'

import type { ItemId } from '@vault/shared'
import { __test__ as todayInternals } from '../hooks/useToday'
import type { Occasion } from '../shared/schemas/items'
import { getBlankGroup, getBlankPerson, type Item } from '../state/items'
import OccasionsSection from './OccasionsSection'

const BIRTHDAY: Occasion = { id: 'b', kind: 'birthday', date: '1990-03-14', repeats: 'yearly' }

const person = (occasions?: Occasion[]): Item => ({ ...getBlankPerson('alice' as ItemId, false), occasions })

function renderSection(item: Item) {
  const onChange = vi.fn<(occasions: Occasion[]) => void>()
  render(<OccasionsSection item={item} onChange={onChange} />)
  return onChange
}

const dialog = () => within(screen.getByRole('dialog'))
const type = (name: RegExp, value: string) => (
  fireEvent.change(dialog().getByRole('textbox', { name }), { target: { value } })
)
function choose(name: RegExp, option: string) {
  fireEvent.mouseDown(dialog().getByRole('combobox', { name }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}
const march = new Date(2000, 2).toLocaleDateString(undefined, { month: 'long' })
const february = new Date(2000, 1).toLocaleDateString(undefined, { month: 'long' })
const save = () => dialog().getByRole<HTMLButtonElement>('button', { name: 'Save' })

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-03-10T09:00:00'), toFake: ['Date'] })
  todayInternals.reset()
})

afterEach(() => {
  vi.useRealTimers()
  todayInternals.reset()
})

describe('OccasionsSection', () => {
  it('adds a birthday without a year to an item that has no list yet', () => {
    const onChange = renderSection(person(undefined))
    fireEvent.click(screen.getByRole('button', { name: 'Add date' }))
    expect(save().disabled).toBe(true)

    type(/Day/, '4')
    choose(/Month/, march)
    fireEvent.click(save())

    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      { id: expect.any(String), kind: 'birthday', date: '--03-04', repeats: 'yearly' },
    ])
  })

  it('adds a named date that happens once, which needs a year', () => {
    const onChange = renderSection(person([BIRTHDAY]))
    fireEvent.click(screen.getByRole('button', { name: 'Add date' }))
    choose(/Occasion/, 'Other')
    type(/Day/, '20')
    choose(/Month/, march)
    fireEvent.click(dialog().getByRole('checkbox', { name: 'Repeats every year' }))
    type(/Description/, ' Wedding ')
    expect(save().disabled).toBe(true)

    type(/Year/, '2026')
    fireEvent.click(save())

    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      BIRTHDAY,
      { id: expect.any(String), kind: 'other', label: 'Wedding', date: '2026-03-20', repeats: 'once' },
    ])
  })

  it('refuses days that do not exist and birthdays in the future', () => {
    renderSection(person([BIRTHDAY]))
    fireEvent.click(screen.getByText('Birthday'))

    type(/Year/, '2027')
    expect(dialog().getByRole('alert').textContent).toContain('future')
    type(/Year/, '1991')
    type(/Day/, '29')
    choose(/Month/, february)
    expect(dialog().getByRole('alert').textContent).toContain('exist')
    expect(save().disabled).toBe(true)

    type(/Year/, '1992')
    expect(save().disabled).toBe(false)
  })

  it('changes a date, keeping what this version does not know about', () => {
    const graduation = { id: 'g', kind: 'graduation', label: 'Finishes', date: '--03-01', repeats: 'monthly', extra: 1 }
    const onChange = renderSection(person([BIRTHDAY, graduation]))
    fireEvent.click(screen.getByText('Finishes'))
    type(/Day/, '2')
    fireEvent.click(save())

    expect(onChange).toHaveBeenCalledExactlyOnceWith([BIRTHDAY, { ...graduation, date: '--03-02' }])
  })

  it('deletes a date', () => {
    const other = { ...BIRTHDAY, id: 'c', kind: 'anniversary' }
    const onChange = renderSection(person([BIRTHDAY, other]))
    fireEvent.click(screen.getByText('Birthday'))
    fireEvent.click(dialog().getByRole('button', { name: 'Delete' }))

    expect(onChange).toHaveBeenCalledExactlyOnceWith([other])
  })

  it('offers birthdays only for people', () => {
    renderSection(getBlankGroup('g' as ItemId, false))
    fireEvent.click(screen.getByRole('button', { name: 'Add date' }))
    fireEvent.mouseDown(dialog().getByRole('combobox', { name: /Occasion/ }))

    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Anniversary', 'Remembrance', 'Other'])
  })
})
