import { parse } from 'csv-parse/browser/esm/sync'

import { generateNoteId } from '.'
import type { Occasion } from '../shared/schemas/items'
import { getBlankGroup, getBlankPerson, getItemName, type Item } from '../state/items'
import { findDateOrder, parseBirthday } from './importBirthdays'
import type { Frequency } from './frequencies'
import { hasBirthday } from './occasions'

type PersonField = 'name' | 'firstname' | 'lastname' | 'description' | 'notes' | 'birthday'
export type PersonRow = Partial<Record<PersonField, string>>

const FIELDS_BY_HEADER = new Map<string, PersonField>([
  ['name', 'name'],
  ['fullname', 'name'],
  ['firstname', 'firstname'],
  ['lastname', 'lastname'],
  ['surname', 'lastname'],
  ['description', 'description'],
  ['summary', 'notes'],
  ['notes', 'notes'],
  ['birthday', 'birthday'],
  ['birthdate', 'birthday'],
  ['dateofbirth', 'birthday'],
  ['dob', 'birthday'],
])

export function parsePeopleCsv(text: string): PersonRow[] {
  return parse<PersonRow>(text, {
    skipEmptyLines: true,
    columns: (headers: string[]) => headers.map(
      header => FIELDS_BY_HEADER.get(header.replace(/[ _-]/g, '').toLowerCase()) ?? null,
    ),
  })
}

function joinNames(...parts: (string | undefined)[]): string {
  return parts.map(part => part?.trim()).filter(Boolean).join(' ')
}

function getRowName(row: PersonRow): string {
  // "Smith, Jane" is the last name, then the first
  const [lastName, ...firstNames] = (row.name ?? '').split(',')
  return joinNames(...firstNames, lastName) || joinNames(row.firstname, row.lastname)
}

function getNameKey(name: string): string {
  return name.normalize().trim().replace(/\s+/g, ' ').toLowerCase()
}

function createBirthday(date: string): Occasion {
  return { id: generateNoteId(), kind: 'birthday', date, repeats: 'yearly' }
}

interface PeopleImport {
  /**
   * The new people and the group they are in, if any, then the existing people given a birthday. Empty
   * if there is nothing to import.
   */
  items: Item[]
  addedCount: number
  /** Existing people who will be given a birthday */
  birthdayNames: string[]
  /** Existing people for whom nothing will change */
  skippedNames: string[]
  /** People whose birthday could be read as more than one day, or as none */
  unreadBirthdayNames: string[]
  /** People whose birthday is left out as someone else has the same name */
  sharedNames: string[]
}

/** Has the imported group's members prayed for in turn, one a day, so that they're on the prayer schedule */
export function prayForImportedGroupDaily(imported: Item[]): Item[] {
  return imported.map(item => item.type === 'group'
    ? { ...item, memberPrayerFrequency: 'daily', memberPrayerTarget: 'one' }
    : item)
}

/**
 * Skips a row when someone already has its name, so that importing a file again adds no one twice.
 * Each existing person accounts for only one row, as different people can share a name. An existing
 * person without a birthday is given the row's, unless the name is shared and it could be someone else's.
 * Only new people are given `prayerFrequency`.
 */
export function importPeople(
  rows: PersonRow[],
  existingPeople: Item[],
  prayerFrequency: Frequency,
): PeopleImport {
  const d = new Date()
  const todaysDate = `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`
  const importGroup = getBlankGroup()
  importGroup.name = `Imported ${todaysDate}`

  const existingByName = new Map<string, Item[]>()
  for (const person of existingPeople) {
    const key = getNameKey(getItemName(person))
    existingByName.set(key, [...(existingByName.get(key) ?? []), person])
  }
  const rowCounts = new Map<string, number>()
  for (const row of rows) {
    const key = getNameKey(getRowName(row))
    rowCounts.set(key, (rowCounts.get(key) ?? 0) + 1)
  }
  const dateOrder = findDateOrder(rows.map(row => row.birthday ?? ''))

  const people: Item[] = []
  const updatedPeople: Item[] = []
  const skippedNames: string[] = []
  const unreadBirthdayNames: string[] = []
  const sharedNames: string[] = []
  const matchedCounts = new Map<string, number>()

  for (const row of rows) {
    const name = getRowName(row)
    if (name === '') {
      continue
    }

    const key = getNameKey(name)
    const existing = existingByName.get(key) ?? []
    const birthdayText = row.birthday?.trim()
    const birthday = birthdayText ? parseBirthday(birthdayText, dateOrder) : undefined

    const matched = matchedCounts.get(key) ?? 0
    if (matched < existing.length) {
      matchedCounts.set(key, matched + 1)
      if (!birthdayText || existing.every(hasBirthday)) {
        skippedNames.push(name)
      } else if (!birthday) {
        skippedNames.push(name)
        unreadBirthdayNames.push(name)
      } else if (existing.length > 1 || rowCounts.get(key)! > 1) {
        skippedNames.push(name)
        sharedNames.push(name)
      } else {
        const [person] = existing
        updatedPeople.push({ ...person, occasions: [...(person.occasions ?? []), createBirthday(birthday)] })
      }
      continue
    }

    if (birthdayText && !birthday) {
      unreadBirthdayNames.push(name)
    }

    const blankPerson = getBlankPerson()
    people.push({
      ...blankPerson,
      name,
      prayerFrequency,
      description: row.description || blankPerson.description,
      notes: row.notes ? [{
        id: generateNoteId(),
        text: row.notes,
        archived: false,
        time: blankPerson.created,
      }] : blankPerson.notes,
      occasions: birthday ? [createBirthday(birthday)] : blankPerson.occasions,
    })

    importGroup.members.push(blankPerson.id)
  }

  return {
    items: people.length > 0 ? [importGroup, ...people, ...updatedPeople] : updatedPeople,
    addedCount: people.length,
    birthdayNames: updatedPeople.map(getItemName),
    skippedNames,
    unreadBirthdayNames,
    sharedNames,
  }
}
