import { toFollowUpDate } from './followUps'
import { toOccasionDate } from './occasions'

/** Which comes first in dates such as 03/04/1990, where nothing in the date itself says */
export type DateOrder = 'day' | 'month'

const YEAR_FIRST = /^(?:(\d{4})[-/.]|--)(\d{1,2})[-/.](\d{1,2})$/
const YEAR_LAST = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/

/**
 * Works out the order of a file's dates with the year last from those that can only be read one way,
 * such as 14/03/1990. Undefined if none say, or if they disagree.
 */
export function findDateOrder(dates: string[]): DateOrder | undefined {
  const orders = new Set<DateOrder>()
  for (const date of dates) {
    const match = YEAR_LAST.exec(date.trim())
    if (!match) continue
    if (Number(match[1]) > 12) orders.add('day')
    if (Number(match[2]) > 12) orders.add('month')
  }
  return orders.size === 1 ? [...orders][0] : undefined
}

/**
 * Reads a birthday as YYYY-MM-DD, or --MM-DD without a year (as Google Contacts writes them). Undefined
 * if it isn't a real day, is in the future, or could be one of two days and the order isn't known.
 */
export function parseBirthday(text: string, order: DateOrder | undefined): string | undefined {
  const yearFirst = YEAR_FIRST.exec(text.trim())
  const yearLast = YEAR_LAST.exec(text.trim())
  let date: string | undefined
  if (yearFirst) {
    const [, year, month, day] = yearFirst
    date = toOccasionDate({ year: year ? Number(year) : undefined, month: Number(month), day: Number(day) })
  } else if (yearLast) {
    const [first, second, year] = yearLast.slice(1).map(Number)
    // The same day either way round, such as 04/04
    const dayFirst = first === second || order === 'day'
    if (!dayFirst && order === undefined) return undefined
    date = toOccasionDate({ year, month: dayFirst ? second : first, day: dayFirst ? first : second })
  }
  return date && date <= toFollowUpDate(new Date()) ? date : undefined
}
