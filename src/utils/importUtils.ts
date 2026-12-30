import { parse } from 'csv-parse/browser/esm/sync'

import { generateNoteId } from '.'
import { getBlankGroup, getBlankPerson, getItemName, type Item } from '../state/items'

type PersonField = 'name' | 'firstname' | 'lastname' | 'description' | 'notes'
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

interface PeopleImport {
  /** The new people and the group they are in, or empty if there is no one to add */
  items: Item[]
  addedCount: number
  skippedNames: string[]
}

/**
 * Skips a row when someone already has its name, so that importing a file again adds no one twice.
 * Each existing person accounts for only one row, as different people can share a name.
 */
export function importPeople(rows: PersonRow[], existingPeople: Item[]): PeopleImport {
  const d = new Date()
  const todaysDate = `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`
  const importGroup = getBlankGroup()
  importGroup.name = `Imported ${todaysDate}`

  const unmatched = new Map<string, number>()
  for (const person of existingPeople) {
    const key = getNameKey(getItemName(person))
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1)
  }

  const people: Item[] = []
  const skippedNames: string[] = []

  for (const row of rows) {
    const name = getRowName(row)
    if (name === '') {
      continue
    }

    const key = getNameKey(name)
    const matches = unmatched.get(key) ?? 0
    if (matches > 0) {
      unmatched.set(key, matches - 1)
      skippedNames.push(name)
      continue
    }

    const blankPerson = getBlankPerson()
    people.push({
      ...blankPerson,
      name,
      description: row.description || blankPerson.description,
      notes: row.notes ? [{
        id: generateNoteId(),
        text: row.notes,
        archived: false,
        time: blankPerson.created,
      }] : blankPerson.notes,
    })

    importGroup.members.push(blankPerson.id)
  }

  return {
    items: people.length > 0 ? [importGroup, ...people] : [],
    addedCount: people.length,
    skippedNames,
  }
}
