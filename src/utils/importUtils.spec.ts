import { importPeople, parsePeopleCsv } from './importUtils'
import { getBlankPerson, type Item } from '../state/items'

function importCsv(text: string, existingPeople: Item[] = []) {
  const result = importPeople(parsePeopleCsv(text), existingPeople, 'monthly')
  const people = result.items.filter(item => item.type === 'person')
  return { ...result, people, names: people.map(person => person.name) }
}

function getPerson(name: string): Item {
  return { ...getBlankPerson(), name }
}

describe('importing people from CSV', () => {
  it('adds each person, and a group of them all', () => {
    const { items, people, addedCount } = importCsv([
      'Name,Description,Notes,Shoe size',
      'Alice,Neighbour,Likes tea,7',
      'Bob,,,9',
    ].join('\n'))

    expect(addedCount).toBe(2)
    expect(people).toMatchObject([
      { name: 'Alice', prayerFrequency: 'monthly', description: 'Neighbour', notes: [{ text: 'Likes tea' }] },
      { name: 'Bob', description: '', notes: [] },
    ])
    const groups = items.filter(item => item.type === 'group')
    expect(groups).toHaveLength(1)
    expect(groups[0].members).toEqual(people.map(person => person.id))
  })

  it.each([
    'First Name,Last Name',
    'first_name,last-name',
    'FirstName,Surname',
  ])('joins separate name columns (%s)', headers => {
    expect(importCsv(`${headers}\nJane,Smith\nCher,\n,Jones\n,`).names)
      .toEqual(['Jane Smith', 'Cher', 'Jones'])
  })

  it('handles a file with only first names', () => {
    expect(importCsv('First name\nJane').names).toEqual(['Jane'])
  })

  it.each([
    ['Smith, Jane', 'Jane Smith'],
    ['Smith,Jane', 'Jane Smith'],
    [' Smith , Mary Jane ', 'Mary Jane Smith'],
    ['Smith,', 'Smith'],
    ['Jane Smith', 'Jane Smith'],
  ])('reads the name "%s" as "%s"', (name, expected) => {
    expect(importCsv(`Name\n"${name}"`).names).toEqual([expected])
  })

  it('skips rows without a name', () => {
    expect(importCsv('Name,Notes\n,Someone\n" , ",Someone\nBob,').names).toEqual(['Bob'])
  })

  it('adds no one when a file is imported again', () => {
    const csv = 'Name\n"Smith, Jane"\nBob\nBob'
    const first = importCsv(csv)
    expect(first.names).toEqual(['Jane Smith', 'Bob', 'Bob'])

    const second = importCsv(csv, first.people)
    expect(second.items).toEqual([])
    expect(second.addedCount).toBe(0)
    expect(second.skippedNames).toEqual(['Jane Smith', 'Bob', 'Bob'])
  })

  it('adds only the people who are new', () => {
    const { names, skippedNames } = importCsv('Name\nBob\nBob\nCarrie', [getPerson('Bob')])
    expect(names).toEqual(['Bob', 'Carrie'])
    expect(skippedNames).toEqual(['Bob'])
  })

  it('ignores case and spacing when matching names', () => {
    expect(importCsv('Name\njane  smith', [getPerson('Jane Smith ')]).addedCount).toBe(0)
  })

  describe('birthdays', () => {
    const birthdays = (people: Item[]) => people.map(person => person.occasions?.map(({ date }) => date))

    it.each(['Birthday', 'Date of Birth', 'DOB', 'birth_date'])('are read from a %s column', header => {
      const { people, unreadBirthdayNames } = importCsv(
        `Name,${header}\nAlice,1990-03-04\nBob, --12-25\nCarol,\nDan,03/04/1990`,
      )
      expect(birthdays(people)).toEqual([['1990-03-04'], ['--12-25'], [], []])
      expect(people[0].occasions).toMatchObject([{ kind: 'birthday', repeats: 'yearly' }])
      expect(unreadBirthdayNames).toEqual(['Dan'])
    })

    it('uses the other dates in the file to tell the day from the month', () => {
      const { people } = importCsv('Name,Birthday\nAlice,03/04/1990\nBob,14/03/1990')
      expect(birthdays(people)).toEqual([['1990-04-03'], ['1990-03-14']])
    })

    it('are given to existing people without one, leaving the rest of the person alone', () => {
      const wedding = { id: 'w', kind: 'anniversary', date: '--01-01', repeats: 'yearly' }
      const alice = { ...getPerson('Alice'), description: 'Neighbour', occasions: [wedding] }
      const { items, addedCount, birthdayNames, skippedNames } = importCsv('Name,Birthday\nalice,1990-03-04', [alice])

      expect(addedCount).toBe(0)
      expect(birthdayNames).toEqual(['Alice'])
      expect(skippedNames).toEqual([])
      expect(items).toEqual([{
        ...alice,
        occasions: [wedding, { id: expect.any(String), kind: 'birthday', date: '1990-03-04', repeats: 'yearly' }],
      }])

      expect(importCsv('Name,Birthday\nAlice,1991-01-01', items)).toMatchObject({ items: [], skippedNames: ['Alice'] })
    })

    it('are left out when it is not clear whose they are', () => {
      const csv = 'Name,Birthday\nBob,1990-03-04'
      expect(importCsv(csv, [getPerson('Bob'), getPerson('Bob')])).toMatchObject({ items: [], sharedNames: ['Bob'] })

      const second = importCsv(`${csv}\nBob,1991-01-01`, [getPerson('Bob')])
      expect(second.sharedNames).toEqual(['Bob'])
      expect(birthdays(second.people)).toEqual([['1991-01-01']])
    })
  })
})
