import { findDateOrder, parseBirthday } from './importBirthdays'

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-03-10T09:00:00'), toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('findDateOrder', () => {
  it('goes by dates that can only be read one way', () => {
    expect(findDateOrder(['03/04/1990', '14/03/1990', '1990-12-31'])).toBe('day')
    expect(findDateOrder(['03/04/1990', ' 3/14/1990 '])).toBe('month')
  })

  it('does not guess when none say, or they disagree', () => {
    expect(findDateOrder(['03/04/1990', '', '1990-03-14'])).toBeUndefined()
    expect(findDateOrder(['14/03/1990', '03/14/1990'])).toBeUndefined()
  })
})

describe('parseBirthday', () => {
  it.each([
    ['1990-03-14', '1990-03-14'],
    ['1990/3/4', '1990-03-04'],
    [' --03-14', '--03-14'],
    ['04/04/1990', '1990-04-04'],
    ['2026-03-10', '2026-03-10'],
  ])('reads %j as %s', (text, expected) => {
    expect(parseBirthday(text, undefined)).toBe(expected)
  })

  it('reads the day and month in the order given', () => {
    expect(parseBirthday('03/04/1990', 'day')).toBe('1990-04-03')
    expect(parseBirthday('03/04/1990', 'month')).toBe('1990-03-04')
  })

  it.each(['03/04/1990', '14/03/90', '1990-02-30', '2026-03-11', '14 March', '-03-14'])('refuses %j', text => {
    expect(parseBirthday(text, undefined)).toBeUndefined()
  })
})
