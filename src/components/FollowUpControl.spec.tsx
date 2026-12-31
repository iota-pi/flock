import { fireEvent, render, screen } from '@testing-library/react'

import { __test__ as todayInternals } from '../hooks/useToday'
import type { Note } from '../shared/schemas/items'
import NotesSection from './NotesSection'

const note: Note = { id: 'n1', text: 'Surgery', archived: false, time: 1 }
const other: Note = { id: 'n2', text: 'Other', archived: true, time: 1 }

function renderNotes(first: Note) {
  const onChange = vi.fn<(notes: Note[]) => void>()
  render(<NotesSection notes={[first, other]} onChange={onChange} />)
  return onChange
}

const openMenu = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const choose = (name: string) => fireEvent.click(screen.getByRole('menuitem', { name }))

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-03-10T09:00:00'), toFake: ['Date', 'setInterval', 'clearInterval'] })
  todayInternals.reset()
})

afterEach(() => {
  todayInternals.reset()
  vi.useRealTimers()
})

describe('FollowUpControl', () => {
  it.each([['Tomorrow', '2026-03-11'], ['In a week', '2026-03-17']])('sets a follow-up for %s', (name, date) => {
    const onChange = renderNotes(note)
    openMenu('Follow up')
    choose(name)

    expect(onChange).toHaveBeenCalledExactlyOnceWith([{ ...note, followUpDate: date }, other])
  })

  it('sets a date from the calendar', () => {
    const onChange = renderNotes(note)
    openMenu('Follow up')
    choose('Pick a date…')
    fireEvent.click(screen.getByRole('gridcell', { name: '20' }))

    expect(onChange).toHaveBeenCalledExactlyOnceWith([{ ...note, followUpDate: '2026-03-20' }, other])
  })

  it('shows the date, and removes the follow-up', () => {
    const onChange = renderNotes({ ...note, followUpDate: '2026-03-11' })
    openMenu('Follow up: Tomorrow')
    choose('Remove follow-up')

    expect(onChange.mock.calls).toStrictEqual([[[note, other]]])
  })

  it('marks a done follow-up as not done', () => {
    const onChange = renderNotes({ ...note, followUpDate: '2026-03-09', followUpDone: 1 })
    openMenu('Followed up')
    choose('Mark as not done')

    expect(onChange.mock.calls).toStrictEqual([[[{ ...note, followUpDate: '2026-03-09' }, other]]])
  })
})
